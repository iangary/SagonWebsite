-- 預購名額：每個規格所有客人合計還能預購幾件，null = 不限（維持舊行為）。

-- AlterTable
ALTER TABLE "product_variants" ADD COLUMN     "preorderQuota" INTEGER;
