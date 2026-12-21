-- Step 2 of the market check: paid Firecrawl sources. Additive only:
-- a column with a default on Source, and a brand-new table.
ALTER TABLE "Source" ADD COLUMN "aiExtract" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "FirecrawlCall" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "storeId" TEXT,
    "sourceId" TEXT,
    "url" TEXT NOT NULL,
    "credits" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX "FirecrawlCall_createdAt_idx" ON "FirecrawlCall"("createdAt");
