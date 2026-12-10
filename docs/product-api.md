# 莎岡選品店 商品 API（給 AI 用）

讓其他 AI／自動化程式直接上架商品、查商品、調整庫存。
**這份文件可以整份貼給要呼叫 API 的 AI 當作說明。**

- 正式站：`https://www.sagan.com.tw/api/v1`（**一定要 https、一定要有 www**；裸網域會 301，部分客戶端轉址時會把 Authorization 丟掉）
- 本機：`http://localhost:3000/api/v1`
- 格式：JSON（UTF-8），body 上限 1 MB

## 驗證

每個請求都要帶：

```
Authorization: Bearer <API 金鑰>
```

- 只接受 `Authorization` 標頭。**不接受** `X-API-Key` 或網址參數 `?key=`。
- 錯誤或缺少金鑰回 `401`。同一個 IP 15 分鐘內失敗 20 次會被暫時擋下（`429`）。
- 每把金鑰 10 分鐘內最多 300 個請求，其中上架（`POST /products`）最多 60 個。超過回 `429`，看 `Retry-After` 標頭秒數再重試。

## 回應格式

成功：

```json
{ "ok": true, ... }
```

失敗：

```json
{ "ok": false, "error": { "code": "invalid_request", "message": "欄位不正確", "details": [...] } }
```

| code | HTTP | 意思 | 該怎麼做 |
|---|---|---|---|
| `unauthorized` | 401 | 金鑰錯或沒帶 | 不要重試，檢查金鑰 |
| `rate_limited` | 429 | 太頻繁 | 等 `Retry-After` 秒後重試 |
| `invalid_request` | 400 | 欄位不對 | 看 `details` 修正後再送 |
| `not_found` | 404 | 找不到商品／SKU | 先用查詢確認 |
| `conflict` | 409 | SKU 已存在 | 商品多半已經建好了，見下方「重送」 |
| `stock_conflict` | 409 | 庫存不能這樣改 | 看 `details`，整批都沒寫入 |
| `internal_error` | 500 | 伺服器錯誤 | 先查詢確認狀態再決定是否重送 |

## 建議流程

1. `GET /taxonomy` 拿可用的品牌、分類。
2. `POST /products` 上架（預設是**草稿**，前台看不到）。
3. 確認無誤後 `PATCH /products/:id` 把 `status` 改成 `ACTIVE`；或上架時直接給 `"status": "ACTIVE"`。
4. 之後進貨、賣掉、盤點都用 `POST /inventory` 改庫存。

**一定要自己指定 SKU**（例如 `LUNA-WHITE-M`）。這樣網路逾時後重送不會重複上架 —— 第二次會收到 `409 conflict`，`details` 會告訴你已經建好的 `productId`。

---

## GET /taxonomy

上架時 `brand`、`categories` 可以填的值。

```json
{
  "ok": true,
  "brands": [{ "slug": "lunaluz", "name": "LUNALUZ" }],
  "categories": [{ "slug": "long-sleeve", "name": "長袖", "nameEn": "Long sleeve", "parentSlug": "pajamas" }]
}
```

## POST /products — 上架

```json
{
  "name": "LUNALUZ 復古朱依紋睡衣",
  "nameEn": "LUNALUZ Vintage Print Pajamas",
  "summary": "100% 純棉，寬鬆好睡",
  "descriptionHtml": "<p>柔軟純棉布料……</p><ul><li>胸寬 58cm</li></ul>",
  "status": "DRAFT",
  "brand": "lunaluz",
  "categories": ["long-sleeve"],
  "images": [
    "https://cdn.example.com/luna-main.jpg",
    "https://cdn.example.com/luna-detail.jpg"
  ],
  "variants": [
    { "name": "米白 / M", "sku": "LUNA-WHITE-M", "price": 1280, "compareAtPrice": 1580, "stock": 5,
      "options": { "顏色": "米白", "尺寸": "M" } },
    { "name": "米白 / L", "sku": "LUNA-WHITE-L", "price": 1280, "stock": 3,
      "options": { "顏色": "米白", "尺寸": "L" } }
  ]
}
```

| 欄位 | 必填 | 說明 |
|---|---|---|
| `name` | ✔ | 商品名，最多 200 字 |
| `variants` | ✔ | 1～50 個規格。沒有顏色尺寸之分就給一個 `{"name":"單一規格", ...}` |
| `variants[].name` | ✔ | 規格名，同一商品內不能重複，最多 60 字 |
| `variants[].price` | ✔ | 售價，新台幣**整數** |
| `variants[].sku` | 建議 | 全站唯一，最多 64 字。不給會自動產生 `SG-XXXXXX` |
| `variants[].stock` | | 庫存，預設 0 |
| `variants[].compareAtPrice` | | 原價（顯示刪除線），必須**高於** `price` |
| `variants[].options` | | 例如 `{"顏色":"米白","尺寸":"M"}`，不給就是 `{"規格": name}` |
| `variants[].weightGram` | | 重量（克），預設 600，影響運費材積 |
| `variants[].preorderEnabled` | | 開放預購，預設 false |
| `status` | | `DRAFT`（預設）或 `ACTIVE` |
| `nameEn` / `summary` / `seoTitle` / `seoDescription` | | 英文名、摘要（500 字）、SEO |
| `descriptionHtml` | | 描述 HTML，最多 10 萬字。只保留基本排版標籤（p、ul、img、strong…），`<script>`、`style`、事件屬性會被移除 |
| `brand` | | 品牌 slug 或名稱 |
| `categories` | | 分類 slug 或名稱的陣列 |
| `compareAtPrice` | | 商品層級的原價，要高於最低售價 |
| `images` | | 最多 10 個 http(s) 圖片網址，**第一張是主圖**。每張 6 MB 以內、20 秒內要能下載完，只接受公開網路上 80／443 埠的網址 |

成功回 `201`：

```json
{
  "ok": true,
  "product": {
    "id": "cm…", "slug": "lunaluz-復古朱依紋睡衣",
    "url": "https://www.sagan.com.tw/product/…", "adminUrl": "https://www.sagan.com.tw/admin/products/cm…",
    "status": "DRAFT", "basePrice": 1280,
    "images": [{ "url": "https://www.sagan.com.tw/uploads/products/…/….webp", "width": 1200, "height": 1600 }],
    "variants": [{ "id": "…", "sku": "LUNA-WHITE-M", "price": 1280, "stock": 5, "reservedStock": 0, "available": 5, … }]
  },
  "imageFailures": [{ "filename": "https://cdn.example.com/luna-detail.jpg", "reason": "HTTP 404" }]
}
```

`imageFailures` 只在有圖片失敗時出現；商品本身已經建好了，圖片可以請人到後台補。

## GET /products — 查詢

| 參數 | 說明 |
|---|---|
| `q` | 名稱（中英文）模糊搜尋，或完全符合的 SKU／slug |
| `sku` | 完全符合的 SKU |
| `status` | `DRAFT`／`ACTIVE`／`ARCHIVED` |
| `limit` | 1～100，預設 50 |
| `cursor` | 上一頁回傳的 `nextCursor` |

```json
{ "ok": true, "products": [ … ], "nextCursor": "cm…" }
```

`nextCursor` 是 `null` 代表沒有下一頁。每個規格的 `available` = `stock` − `reservedStock`（未付款訂單佔住的件數），就是現在還能賣幾件。

## GET /products/:idOrSlug — 單一商品

`:idOrSlug` 可以是 `id` 或 `slug`（中文 slug 要 URL encode）。

## PATCH /products/:idOrSlug — 上下架、改文案

只給要改的欄位：

```json
{ "status": "ACTIVE" }
```

可改：`status`（`DRAFT`／`ACTIVE`／`ARCHIVED`）、`name`、`nameEn`、`summary`、`descriptionHtml`、`seoTitle`、`seoDescription`。
**價格、規格、圖片不能用 API 改**，請到後台。下架用 `ARCHIVED`（前台看不到，資料保留）。

## POST /inventory — 改庫存

用 SKU 指定規格，每一筆二選一：

- `stock`：**設定成**這個數字（盤點後同步用）
- `adjust`：**增減**（進貨 `+20`、損耗 `-1`）。多個程式同時改同一個 SKU 時用這個比較安全

```json
{
  "items": [
    { "sku": "LUNA-WHITE-M", "stock": 12 },
    { "sku": "LUNA-WHITE-L", "adjust": -1 }
  ]
}
```

一次最多 200 筆，同一個 SKU 不能出現兩次。成功：

```json
{
  "ok": true,
  "items": [
    { "sku": "LUNA-WHITE-M", "variantId": "…", "productId": "…",
      "previousStock": 5, "stock": 12, "reservedStock": 2, "available": 10 }
  ]
}
```

**整批全有或全無**：只要有一筆不行，整批都不會寫入，回 `409 stock_conflict`（全部都是找不到 SKU 時是 `404 not_found`）：

```json
{
  "ok": false,
  "error": {
    "code": "stock_conflict",
    "message": "有幾筆不能套用，整批都沒有寫入，修正後請整批重送",
    "details": [
      { "sku": "LUNA-WHITE-L", "reason": "below_reserved", "message": "目前庫存 3，已有 2 件被未付款訂單佔用，庫存不能低於 2（這次會變成 1）" },
      { "sku": "NOPE", "reason": "not_found", "message": "找不到這個 SKU" }
    ]
  }
}
```

庫存不能低於 `reservedStock`（客人已下單、還沒付款的件數）。

## curl 範例

```bash
curl -s https://www.sagan.com.tw/api/v1/products?sku=LUNA-WHITE-M \
  -H "Authorization: Bearer $SAGON_API_KEY"

curl -s -X POST https://www.sagan.com.tw/api/v1/inventory \
  -H "Authorization: Bearer $SAGON_API_KEY" -H "Content-Type: application/json" \
  -d '{"items":[{"sku":"LUNA-WHITE-M","adjust":10}]}'
```

---

## 給店家：設定與管理（AI 不用看這段）

### 產生與啟用金鑰

每個 AI／程式一把，名稱會記在稽核紀錄裡：

```bash
openssl rand -hex 32
```

寫進正本 `docs/sagon-deploy/.env.production`（逗號分隔多把）：

```
PRODUCT_API_KEYS=claude:<64 字元>,inventory-bot:<64 字元>
```

照 CLAUDE.md 的「送檔流程」送上主機、`chmod 600`、`--force-recreate web`。
留空或不設 = API 關閉（所有請求 401）。格式錯（金鑰短於 32 字元、名稱重複）容器會起不來，log 會寫原因。

### 撤銷

拿掉那一段、重新送檔並重建 web 容器即可，立即失效。懷疑外洩就馬上撤、換新的。

### 查誰改了什麼

所有寫入都進 `audit_logs`：`userId` 是 null，`after.apiClient` 是金鑰名稱。

```sql
SELECT "createdAt", action, "entityId", after
  FROM audit_logs
 WHERE after->>'apiClient' IS NOT NULL
 ORDER BY "createdAt" DESC LIMIT 50;
```

### 安全設計

- 金鑰只收 `Authorization: Bearer`（Caddy 的 log 預設會遮這個標頭；自訂標頭不會）。伺服器記憶體裡只放 SHA-256 雜湊，比對用固定時間比較。
- 金鑰的權限只有商品與庫存：碰不到訂單、會員、金流、優惠券、後台設定。
- 下載圖片防 SSRF：只連公網 80／443；在**建立連線當下**檢查解析出的 IP（擋 DNS rebinding），轉址每一跳都重新檢查；大小邊讀邊算；下載的內容要能被解成圖片才會存，而且不會回傳給呼叫端。
- 描述 HTML 寫入前就過允許清單；前台與後台顯示時還會再過一次。
- 輸入用 zod 白名單驗證：`reservedStock`、`basePrice`、`isActive` 等欄位不能從 API 塞進來。
- 改庫存用列鎖，與客人下單的預扣不會互相蓋掉。
- 呼叫 API 的 AI 本身可能被它讀到的網頁內容誘導（prompt injection）。上架預設是草稿就是為了這點 —— 若不放心，就讓 AI 只建草稿、由人在後台確認後上架。
