import 'server-only'
import {
  Prisma,
  type Order,
  type OrderItem,
  type Shipment,
  type ShipmentStatus,
  type ShippingMethod,
} from '@prisma/client'
import { db } from '@/lib/db'
import { enqueue } from '@/lib/queue'
import {
  createShipment,
  isC2C,
  mapLogisticsStatus,
  GOODS_AMOUNT_MAX,
  GOODS_AMOUNT_MIN,
} from '@/lib/ecpay/logistics'
import { senderConfig } from '@/lib/ecpay/config'
import { downloadObt, parsingAddress, printObt, TcatApiError } from '@/lib/tcat/client'
import { tcatConfig } from '@/lib/tcat/config'
import { isDeliverable } from '@/lib/tcat/fields'
import { saveLabel } from '@/lib/tcat/labels'
import { buildTcatOrder, goodsNameFor, totalQuantityOf, TcatOrderInvalid } from '@/lib/tcat/order'
import { parseEcpayDate } from './payment'
import { markCodCollected } from './payment-method'

/**
 * 出貨分兩條路：超商取貨走綠界，宅配走黑貓（我們自己簽約的，不經綠界）。
 *
 * 兩者的建單方式完全不同，所以抽一層 provider，呼叫端只認 shippingMethod。
 */

type OrderForShipment = Order & { shipment: Shipment; items: OrderItem[] }

/** 建單結果。manual 代表這條通路要人工處理，不會（或不該再）打外部 API。 */
export type ShipmentCreation =
  | {
      status: 'created'
      allPayLogisticsId?: string
      shipmentNo?: string
      cvsValidationNo?: string
      /** 黑貓才有：已下載的託運單 PDF */
      label?: { path: string; downloadedAt: Date }
      /** 黑貓才有：託運單下載編號，24 小時內可補抓 PDF */
      labelFileNo?: { fileNo: string; issuedAt: Date }
      /** 建單成功但有需要人工留意的事（例如 PDF 沒抓到） */
      labelWarning?: string
      raw: unknown
    }
  | { status: 'manual'; note: string }

export interface ShippingProvider {
  readonly name: string
  create(order: OrderForShipment): Promise<ShipmentCreation>
}

export const ecpayCvsProvider: ShippingProvider = {
  name: '綠界超商取貨',

  async create(order) {
    const subType = order.shipment.logisticsSubType

    if (!isC2C(subType)) {
      throw new Error(`綠界只開通超商 C2C，不支援 ${subType}`)
    }
    if (!order.shipment.cvsStoreId) {
      throw new Error('超商取貨缺少門市代號，無法建單')
    }

    // 綠界的 GoodsAmount 只收 1~20,000。超出範圍送出去只會被退件並無限重試，
    // 不如直接轉人工處理。
    const amount = order.grandTotal
    if (amount < GOODS_AMOUNT_MIN || amount > GOODS_AMOUNT_MAX) {
      return {
        status: 'manual',
        note: `訂單金額 ${amount} 超出綠界超商取貨的 ${GOODS_AMOUNT_MIN}~${GOODS_AMOUNT_MAX} 元限制，需改用其他方式出貨`,
      }
    }

    const result = await createShipment({
      // 物流訂單編號不能與金流的 MerchantTradeNo 相同，加後綴區分；
      // 重新建單過的單要換新的一組（綠界的物流編號不可重複使用）
      merchantTradeNo: logisticsTradeNoFor(
        order.orderNo,
        await logisticsAttemptOf(order.shipment.id),
      ),
      subType,
      goodsAmount: amount,
      goodsName: goodsNameFor(order.items),
      receiverName: order.shipment.receiverName,
      receiverCellphone: order.shipment.receiverCell,
      receiverEmail: order.email,
      receiverStoreId: order.shipment.cvsStoreId,
      // 貨到付款：請超商代收貨款。代收金額由綠界規定必須等於 GoodsAmount。
      isCollection: order.shipment.isCollection,
    })

    if (!result.ok) {
      await db.shipment.update({
        where: { id: order.shipment.id },
        data: {
          status: 'FAILED',
          failReason: result.error?.slice(0, 500) ?? '未知錯誤',
          rawResponse: result.raw,
        },
      })
      // 丟出去讓 BullMQ 重試；連續失敗會留在 failed 佇列由後台處理
      throw new Error(`建立物流訂單失敗：${result.error}`)
    }

    return {
      status: 'created',
      allPayLogisticsId: result.allPayLogisticsId,
      shipmentNo: result.shipmentNo,
      cvsValidationNo: result.cvsValidationNo,
      raw: result.raw,
    }
  },
}

/**
 * 黑貓宅急便（統一速達印單 API）。
 *
 * 流程三步：
 *   1. ParsingAddress  查收件地址的黑貓郵碼（唯讀，可安全重試）
 *   2. PrintOBT        建單並配號 ←── 有副作用，成功即託運單成立
 *   3. DownloadOBT     抓託運單 PDF（FileNo 只有 24 小時）
 *
 * **第 2 步之後這支函式不再往外 throw**，因為 throw 會進 BullMQ 重試迴圈，
 * 而 PrintOBT 沒有冪等鍵 —— 重跑一次就是第二張真實託運單、第二筆運費。
 * 所以：
 *   - 第 2 步失敗 → 轉 manual。黑貓明確退件（IsOK='N'）時單沒成立，修正後可直接重送；
 *     逾時或斷線則要請人去黑貓後台確認到底建了沒（見 adminRecordTcatShipment）
 *   - 第 3 步失敗 → 狀態仍是 CREATED（單確實成立了），只把警告寫進 failReason
 */
export const tcatProvider: ShippingProvider = {
  name: '黑貓宅急便',

  async create(order) {
    const { shipment } = order

    if (!shipment.receiverAddress) {
      return { status: 'manual', note: '宅配訂單沒有收件地址，無法建單' }
    }

    // 1. 地址要先換得到黑貓郵碼，換不到就是黑貓送不到這個地址
    const postNumbers = await parsingAddress([shipment.receiverAddress])
    const postNumber = postNumbers.get(shipment.receiverAddress)

    if (!isDeliverable(postNumber)) {
      // 這種失敗重試幾次都一樣，不要 throw 進 BullMQ 重試迴圈
      return {
        status: 'manual',
        note: `黑貓查無此地址的配送郵碼，可能是地址有誤或不在配送範圍：${shipment.receiverAddress}`,
      }
    }

    let tcatOrder
    try {
      tcatOrder = buildTcatOrder(
        {
          orderNo: order.orderNo,
          recipientName: shipment.receiverName,
          recipientTel: shipment.receiverPhone,
          recipientMobile: shipment.receiverCell,
          recipientAddress: shipment.receiverAddress,
          senderZip: tcatConfig.senderZip,
          senderName: senderConfig.name,
          senderTel: senderConfig.phone,
          senderMobile: senderConfig.cellphone,
          senderAddress: senderConfig.address,
          productName: goodsNameFor(order.items),
          totalQuantity: totalQuantityOf(order.items),
          // 貨到付款：請黑貓司機代收貨款
          collectionAmount: shipment.isCollection ? order.grandTotal : 0,
        },
        {
          productTypeId: tcatConfig.productTypeId,
          defaultSpec: tcatConfig.defaultSpec,
          specQtyStep: tcatConfig.specQtyStep,
        },
      )
    } catch (error) {
      // 資料本身不合規（例如電話手機都是空的），重試不會變好
      if (error instanceof TcatOrderInvalid) {
        return { status: 'manual', note: `訂單資料不符合黑貓規格：${error.message}` }
      }
      throw error
    }

    // 2. 建單。
    //
    // 這一步**絕對不能讓錯誤往上拋進 BullMQ 重試**。PrintOBT 沒有冪等鍵，
    // 而失敗有兩種：被退件（單沒成立）和逾時／斷線（單可能已經成立，只是回應沒回來）。
    // 這兩種在我們這端長得一模一樣，無法分辨。自動重試等於在後者的情況下
    // 建出第二張真實託運單 —— 真的會被收兩次運費、倉庫也會多貼一張單。
    //
    // 所以一律轉人工：請人去黑貓後台確認到底建了沒，再決定要不要重送。
    // 代價是網路瞬斷也要人工重觸發，以我們的單量來說這個交換是划算的。
    let result
    try {
      result = await printObt([tcatOrder])
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      console.error('[tcat] 建單失敗', order.orderNo, error)

      // 黑貓回了完整電文說不行（E009 憑證錯誤、欄位不合規…）：單一定沒成立。
      // 照樣不自動重試（重試幾次都是同一個答案），但提示要講清楚「可以放心重送」，
      // 否則客服會以為單可能建了，跑去黑貓系統手動再開一張。
      if (error instanceof TcatApiError && error.rejected) {
        return {
          status: 'manual',
          note: `黑貓退回建單：${reason}。託運單沒有成立，修正問題後可直接重新建單。`,
        }
      }
      return {
        status: 'manual',
        note: `黑貓建單未回覆成功：${reason}。請先到黑貓系統確認訂單 ${tcatOrder.OrderId} 是否已成立，再決定是否重送 —— 直接重送可能會建出第二張託運單。`,
      }
    }

    const labelFileNo = { fileNo: result.fileNo, issuedAt: new Date() }

    const obtNumber = result.obtNumbers.get(tcatOrder.OrderId)

    if (!obtNumber) {
      // 建單回成功卻沒給單號，這是不該發生的；留 raw 讓人工去黑貓後台對
      return {
        status: 'manual',
        note: `黑貓回應成功但沒有託運單號，請至黑貓系統確認訂單 ${tcatOrder.OrderId}`,
      }
    }

    // 3. 抓 PDF。失敗不影響託運單已成立的事實，只記下來讓後台重抓
    let label: { path: string; downloadedAt: Date } | undefined
    try {
      const pdf = await downloadObt(result.fileNo)
      label = { path: await saveLabel(order.orderNo, pdf), downloadedAt: new Date() }
    } catch (error) {
      console.error('[tcat] 託運單已建立但 PDF 下載失敗', order.orderNo, error)
    }

    return {
      status: 'created',
      shipmentNo: obtNumber,
      label,
      labelFileNo,
      labelWarning: label
        ? undefined
        : `託運單 ${obtNumber} 已成立，但 PDF 下載失敗。請在 24 小時內到訂單頁按「重新下載託運單」。`,
      raw: { obtNumber, fileNo: result.fileNo, printDateTime: result.printDateTime },
    }
  },
}

export function providerFor(shippingMethod: ShippingMethod): ShippingProvider {
  return shippingMethod === 'CVS' ? ecpayCvsProvider : tcatProvider
}

/**
 * 付款成功後建立物流訂單。由 worker 呼叫，失敗會自動重試。
 */
export async function createShipmentForOrder(orderId: string): Promise<void> {
  const order = await db.order.findUnique({
    where: { id: orderId },
    include: { shipment: true, items: true },
  })

  if (!order?.shipment) throw new Error(`訂單沒有物流資料：${orderId}`)

  // 已經建過就不要再建一次（重試或重複派工）。
  // 一定要看 shipmentNo 而不是 allPayLogisticsId —— 後者只有綠界會回，
  // 黑貓建單成功也是空的，光看它會讓每次重試都再建一張真實託運單。
  if (order.shipment.shipmentNo || order.shipment.allPayLogisticsId) return

  if (order.status === 'CANCELLED' || order.status === 'REFUNDED') return

  const result = await providerFor(order.shippingMethod).create(
    order as OrderForShipment,
  )

  // 需要人工建單：留在 PENDING 等後台處理，不要 throw（throw 會讓 BullMQ 一直重試）
  if (result.status === 'manual') {
    await db.$transaction([
      db.shipment.update({
        where: { id: order.shipment.id },
        data: { status: 'PENDING', statusMsg: result.note.slice(0, 500), failReason: null },
      }),
      db.order.update({
        where: { id: order.id },
        data: { status: order.status === 'PAID' ? 'PROCESSING' : order.status },
      }),
    ])
    return
  }

  await db.$transaction([
    db.shipment.update({
      where: { id: order.shipment.id },
      data: {
        allPayLogisticsId: result.allPayLogisticsId ?? null,
        shipmentNo: result.shipmentNo ?? null,
        cvsValidationNo: result.cvsValidationNo ?? null,
        status: 'CREATED',
        // 託運單已成立，所以狀態是 CREATED；但 PDF 沒抓到要留訊息給後台
        failReason: result.labelWarning ?? null,
        labelPath: result.label?.path ?? null,
        labelDownloadedAt: result.label?.downloadedAt ?? null,
        labelFileNo: result.labelFileNo?.fileNo ?? null,
        labelFileNoIssuedAt: result.labelFileNo?.issuedAt ?? null,
        rawResponse: result.raw as Prisma.InputJsonValue,
      },
    }),
    db.order.update({
      where: { id: order.id },
      // 已付款 → 備貨中
      data: { status: order.status === 'PAID' ? 'PROCESSING' : order.status },
    }),
  ])
}

/**
 * 「作廢舊寄件單、重新建單」寫進物流軌跡時用的代碼。
 * 這幾筆軌跡同時是「這張單建過第幾次」的唯一依據（見 logisticsAttemptOf），不要刪。
 */
export const RECREATED_STATUS_CODE = 'RECREATED'

/**
 * 綠界物流訂單的 MerchantTradeNo。
 *
 * 第一張是「訂單編號 + L」（跟金流的 MerchantTradeNo 區分），重新建單的依序是 L2、L3…
 * —— 綠界規定物流交易編號不可重複使用，寄件單過期後要再建一張只能換號。
 * 上限 20 字元，超過時截訂單編號而不是截後綴。
 */
export function logisticsTradeNoFor(orderNo: string, attempt: number): string {
  const suffix = attempt > 1 ? `L${attempt}` : 'L'
  return `${orderNo.slice(0, 20 - suffix.length)}${suffix}`
}

/** 這張物流單現在是第幾次建單（1 起算）。 */
async function logisticsAttemptOf(shipmentId: string): Promise<number> {
  const recreated = await db.logisticsStatusLog.count({
    where: { shipmentId, statusCode: RECREATED_STATUS_CODE },
  })
  return recreated + 1
}

/** 超商寄件單還沒寄出（建好了但包裹沒進店）才可以作廢重建 */
const RECREATABLE_STATUSES: ShipmentStatus[] = ['CREATED', 'FAILED']

/**
 * 超商寄件單過期（或因故不能用）時，作廢舊的、換一組新編號重新向綠界建單。
 *
 * 綠界沒有延長寄件期限、也沒有重發寄件代碼的 API（全家 C2C 連取消的 API 都沒有），
 * 唯一的辦法就是另建一張。舊單的綠界物流編號、寄貨編號完整寫進物流軌跡，
 * 日後跟綠界對帳或舊單還有回拋進來時查得到（見 handleLogisticsReply）。
 *
 * 只做超商：黑貓的託運單沒有「過期」這回事，而且 PrintOBT 重建就是第二筆運費。
 */
export async function recreateCvsShipment(orderId: string, actor: string): Promise<void> {
  const shipment = await db.shipment.findUnique({
    where: { orderId },
    include: { order: { select: { status: true, orderNo: true } } },
  })
  if (!shipment) throw new Error('這張訂單沒有物流資料')
  if (shipment.logisticsType !== 'CVS') throw new Error('只有超商取貨的物流單可以重新建立')
  if (!shipment.allPayLogisticsId && !shipment.shipmentNo) {
    throw new Error('這張訂單還沒有物流單，直接按「建立物流訂單」即可')
  }
  if (!RECREATABLE_STATUSES.includes(shipment.status)) {
    throw new Error('包裹已經寄出，不能重新建立物流單')
  }
  if (shipment.order.status === 'CANCELLED' || shipment.order.status === 'REFUNDED') {
    throw new Error('訂單已取消或已退款，不需要建物流單')
  }

  const oldTradeNo = logisticsTradeNoFor(
    shipment.order.orderNo,
    await logisticsAttemptOf(shipment.id),
  )

  await db.$transaction(async (tx) => {
    // 條件式更新搶下這次作廢：兩個人同時按時只有一個會成功，不會連跳兩個編號
    const claimed = await tx.shipment.updateMany({
      where: {
        id: shipment.id,
        status: { in: RECREATABLE_STATUSES },
        allPayLogisticsId: shipment.allPayLogisticsId,
        shipmentNo: shipment.shipmentNo,
      },
      data: {
        allPayLogisticsId: null,
        shipmentNo: null,
        cvsValidationNo: null,
        status: 'PENDING',
        statusCode: null,
        statusMsg: null,
        failReason: null,
        rawResponse: Prisma.DbNull,
      },
    })
    if (claimed.count === 0) throw new Error('物流單狀態剛才變動了，請重新整理頁面')

    await tx.logisticsStatusLog.create({
      data: {
        shipmentId: shipment.id,
        statusCode: RECREATED_STATUS_CODE,
        message:
          `作廢舊寄件單（物流交易編號 ${oldTradeNo}、綠界物流編號 ${shipment.allPayLogisticsId ?? '—'}、` +
          `寄貨編號 ${shipment.shipmentNo ?? '—'}），由 ${actor} 重新建單`,
        occurredAt: new Date(),
        raw: {
          merchantTradeNo: oldTradeNo,
          allPayLogisticsId: shipment.allPayLogisticsId,
          shipmentNo: shipment.shipmentNo,
          cvsValidationNo: shipment.cvsValidationNo,
          statusCode: shipment.statusCode,
          statusMsg: shipment.statusMsg,
        },
      },
    })
  })

  // 建單失敗時 shipment 會是 FAILED、沒有編號 —— 後台可以直接再按「建立物流訂單」，
  // 用的還是這次的新編號（計數看的是作廢軌跡，不是建單次數）
  await createShipmentForOrder(orderId)
}

/**
 * 處理綠界的物流狀態回拋。
 * 每一次回拋都寫一筆 log，並把對應得到的狀態同步到 Shipment 與 Order。
 */
export async function handleLogisticsReply(params: Record<string, string>): Promise<void> {
  const allPayLogisticsId = params.AllPayLogisticsID
  const merchantTradeNo = params.MerchantTradeNo

  const statusCode = params.RtnCode ?? ''
  const message = params.RtnMsg ?? ''
  const occurredAt = parseEcpayDate(params.UpdateStatusDate) ?? new Date()

  // 先用綠界物流編號找。
  let shipment = allPayLogisticsId
    ? await db.shipment.findFirst({ where: { allPayLogisticsId } })
    : null

  // 找不到時再用訂單編號回推 —— 綠界很常在 Create 的 HTTP 回應還沒寫進 DB 之前
  // 就先送出第一筆狀態回拋，這時我們這端還不知道 AllPayLogisticsID。
  // 物流訂單編號是「金流編號 + L」，重新建單過的是 L2、L3…（見 logisticsTradeNoFor）。
  if (!shipment && merchantTradeNo) {
    const orderNo = merchantTradeNo.replace(/L\d*$/, '')
    const candidate = await db.shipment.findFirst({ where: { order: { orderNo } } })

    if (candidate) {
      const current = logisticsTradeNoFor(orderNo, await logisticsAttemptOf(candidate.id))
      if (merchantTradeNo !== current) {
        // 已經作廢、被重新建單取代的舊寄件單。留一筆軌跡供查，但絕不能拿它的狀態
        // 去改現在這張單 —— 否則舊單的「過期／取消」會把新單一起標成失敗。
        await db.logisticsStatusLog.create({
          data: {
            shipmentId: candidate.id,
            statusCode,
            message: `（已作廢的舊寄件單 ${merchantTradeNo}）${message}`.slice(0, 500),
            occurredAt,
            raw: params,
          },
        })
        return
      }
      shipment = candidate
    }
  }

  if (!shipment) {
    throw new Error(`找不到對應的物流單：${allPayLogisticsId ?? merchantTradeNo ?? '(無識別碼)'}`)
  }

  await db.logisticsStatusLog.create({
    data: {
      shipmentId: shipment.id,
      statusCode,
      message,
      occurredAt,
      raw: params,
    },
  })

  const mapped = mapLogisticsStatus(statusCode)

  await db.shipment.update({
    where: { id: shipment.id },
    data: {
      statusCode,
      statusMsg: message.slice(0, 500),
      ...(mapped ? { status: mapped } : {}),
      // 回拋比 Create 的回應早到時，這裡順便把物流編號補起來
      ...(allPayLogisticsId && !shipment.allPayLogisticsId ? { allPayLogisticsId } : {}),
      // 首次回拋時可能才拿到單號
      ...(params.CVSPaymentNo && !shipment.shipmentNo ? { shipmentNo: params.CVSPaymentNo } : {}),
      ...(params.BookingNote && !shipment.shipmentNo ? { shipmentNo: params.BookingNote } : {}),
    },
  })

  if (!mapped) return

  await advanceOrderForShipmentStatus(shipment.orderId, mapped)
}

/**
 * 物流狀態帶動訂單狀態。
 *
 * 綠界（回拋）與黑貓（輪詢）都會走到這裡 —— 兩邊的規則必須一致，
 * 所以抽成一支共用，不要各自複製一份。
 */
export async function advanceOrderForShipmentStatus(
  orderId: string,
  mapped: ShipmentStatus,
): Promise<void> {
  const orderStatus =
    mapped === 'PICKED_UP'
      ? 'COMPLETED'
      : mapped === 'IN_TRANSIT' || mapped === 'ARRIVED'
        ? 'SHIPPED'
        : null

  if (!orderStatus) return

  const order = await db.order.findUnique({ where: { id: orderId }, select: { status: true } })
  if (!order) return

  // 貨到付款的錢是在取貨／配達那一刻收到的（超商櫃檯或司機收現），
  // 這是唯一能自動確認「客戶付了」的時點。沒有這段，貨到付款的訂單
  // 會永遠停在「尚未收款」，後台看不出到底收到錢了沒。
  //
  // 這裡刻意不寄信：客人是當面付錢、當場拿到貨，不需要再通知。
  // 唯一現成的「付款成功」信寫的是「正在為您備貨中」，寄給已經取貨的人反而讓人以為還有東西沒寄。
  if (mapped === 'PICKED_UP') {
    await markCodCollected(orderId, { note: '物流回報已取貨／已配達，代收貨款視為已收' })
  }

  // 已完成的訂單不要被較早的狀態往回推
  const isRegression = order.status === 'COMPLETED' && orderStatus === 'SHIPPED'
  if (isRegression || order.status === orderStatus) return

  await db.order.update({
    where: { id: orderId },
    data: {
      status: orderStatus,
      // 評論邀請的排程要算「完成後過了幾天」，updatedAt 會被其他更新蓋掉
      ...(orderStatus === 'COMPLETED' ? { completedAt: new Date() } : {}),
    },
  })
  if (orderStatus === 'SHIPPED') {
    await enqueue('send-email', { template: 'shipped', orderId })
  }
}
