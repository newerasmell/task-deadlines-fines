import { Router } from "express";
import { z } from "zod";
import { domainOf, MarketError } from "../lib/marketMatch";
import { prisma } from "../lib/prisma";
import { MarketBusyError, marketJob, paidSources, shopifySources, startMarketCheck } from "../services/marketCheck";
import { firecrawlStatus } from "../services/firecrawl";
import { shopInfo } from "../services/shopifyShop";

export const marketRouter = Router();

async function actorName(userId: string | undefined): Promise<string> {
  if (!userId) return "—";
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
  return user?.name ?? "—";
}

marketRouter.get("/:storeId/status", async (req, res) => {
  const [shopify, paid, firecrawl] = await Promise.all([
    shopifySources(req.params.storeId),
    paidSources(req.params.storeId),
    firecrawlStatus(),
  ]);
  res.json({
    job: marketJob(req.params.storeId),
    shopifySourceCount: shopify.length,
    paidSourceCount: paid.length,
    firecrawl,
  });
});

const checkSchema = z.object({
  productIds: z.array(z.string().min(1)).min(1).max(500).optional(),
  paid: z.enum(["confirm", "skip"]).optional(),
});

// Only ever started by a person: all products (no productIds) or the ones picked.
marketRouter.post("/:storeId/check", async (req, res) => {
  const parsed = checkSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Невалиден списък с продукти." });
  try {
    const result = await startMarketCheck(
      req.params.storeId,
      await actorName(req.userId),
      parsed.data.productIds,
      parsed.data.paid
    );
    // A paid check that is big (or over the cap) waits for a person to confirm what it costs.
    if ("needsConfirm" in result) return res.json({ ok: false, ...result });
    res.json({ ok: true, job: result });
  } catch (err) {
    if (err instanceof MarketBusyError) return res.status(409).json({ error: err.message });
    if (err instanceof MarketError) return res.status(400).json({ error: err.message });
    throw err;
  }
});

// Lets the source form say at once whether an address is a Shopify shop.
marketRouter.post("/shop-info", async (req, res) => {
  try {
    const domain = domainOf(String(req.body?.url ?? ""));
    const info = await shopInfo(domain);
    res.json({ domain, ...info });
  } catch (err) {
    if (err instanceof MarketError) return res.status(400).json({ error: err.message });
    throw err;
  }
});
