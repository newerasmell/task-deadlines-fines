-- Shopify market check (manual only): extra facts about a competitor offer.
-- Every column is nullable or has a default, so existing CompetitorPrice
-- rows are untouched (see CLAUDE.md's migration rules).
ALTER TABLE "CompetitorPrice" ADD COLUMN "autoProductId" TEXT;
ALTER TABLE "CompetitorPrice" ADD COLUMN "relatedProductIds" TEXT;
ALTER TABLE "CompetitorPrice" ADD COLUMN "matchHow" TEXT;
ALTER TABLE "CompetitorPrice" ADD COLUMN "ml" REAL;
ALTER TABLE "CompetitorPrice" ADD COLUMN "tester" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "CompetitorPrice" ADD COLUMN "available" BOOLEAN NOT NULL DEFAULT true;

-- Competitors on Shopify are checked only by hand from now on.
UPDATE "Source" SET "autoRefresh" = false WHERE "type" = 'shopify_json';
