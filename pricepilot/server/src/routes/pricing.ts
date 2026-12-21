import { Response, Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { env } from "../lib/env";
import { getRatesTo } from "../lib/exchangeRates";
import { computeSuggestion } from "../services/suggestionEngine";
import { mlOf, perMlPrice } from "../lib/marketMatch";
import {
  applySaleDiscount,
  computeK,
  computeMarkdown,
  flagForPrice,
  parseScenarios,
  pickScenario,
  priceFromCost,
  rawBasePriceFromCoefficient,
  roundCharmPrice,
  varyPriceForSharedCost,
} from "../services/codPricingEngine";

export const pricingRouter = Router();

const priorityToggleSchema = z.object({ priority: z.boolean() });

pricingRouter.patch("/product/:id/priority", async (req, res) => {
  const parsed = priorityToggleSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  try {
    const product = await prisma.product.update({ where: { id: req.params.id }, data: { priority: parsed.data.priority } });
    res.json({ id: product.id, priority: product.priority });
  } catch {
    res.status(404).json({ error: "Product not found" });
  }
});

const STALE_AFTER_MS = 48 * 60 * 60 * 1000;

pricingRouter.get("/:storeId", async (req, res) => {
  const store = await prisma.store.findUnique({ where: { id: req.params.storeId } });
  if (!store) return res.status(404).json({ error: "Store not found" });

  if (store.pricingProfile === "cod_formula") {
    return sendCodPricingTable(res, store);
  }

  // EUR is the team's fixed reference currency — every sum shown for a
  // store whose own currency isn't EUR gets a small "≈ X EUR" alongside it,
  // regardless of which currency it's natively in (store or competitor).

  const [products, sources, costs, productCategories, categories] = await Promise.all([
    prisma.product.findMany({ where: { storeId: store.id }, orderBy: { title: "asc" } }),
    prisma.source.findMany({ where: { storeId: store.id }, orderBy: { createdAt: "asc" } }),
    prisma.cost.findMany({ where: { storeId: store.id } }),
    prisma.productCategory.findMany({ where: { product: { storeId: store.id } }, select: { productId: true, categoryId: true } }),
    prisma.category.findMany({ where: { storeId: store.id }, select: { id: true, title: true }, orderBy: { title: "asc" } }),
  ]);

  const categoryIdsByProduct = new Map<string, string[]>();
  for (const pc of productCategories) {
    const list = categoryIdsByProduct.get(pc.productId) ?? [];
    list.push(pc.categoryId);
    categoryIdsByProduct.set(pc.productId, list);
  }

  const activeSourceIds = new Set(sources.filter((s) => s.active).map((s) => s.id));
  const competitorPrices = await prisma.competitorPrice.findMany({
    where: { sourceId: { in: sources.map((s) => s.id) }, productId: { in: products.map((p) => p.id) } },
  });
  // Shopify market check: the same perfume in other sizes — only a
  // price-per-ml reference for a row with no same-size offer.
  const otherSizeOffers = await prisma.competitorPrice.findMany({
    where: { sourceId: { in: [...activeSourceIds] }, relatedProductIds: { not: null }, available: true },
  });
  const otherSizeByProduct = new Map<string, typeof otherSizeOffers>();
  for (const cp of otherSizeOffers) {
    for (const id of (cp.relatedProductIds ?? "").split(",")) {
      if (id) otherSizeByProduct.set(id, [...(otherSizeByProduct.get(id) ?? []), cp]);
    }
  }

  // One rate lookup per distinct non-EUR currency actually present (the
  // store's own currency plus every competitor currency), not one per cell.
  const eurRates = await getRatesTo(
    [store.currency, ...competitorPrices.map((cp) => cp.currency), ...otherSizeOffers.map((cp) => cp.currency)],
    "EUR"
  );
  const toStoreCurrency = (price: number, currency: string): number | null => {
    if (currency === store.currency) return price;
    const from = currency === "EUR" ? 1 : eurRates.get(currency);
    const to = store.currency === "EUR" ? 1 : eurRates.get(store.currency);
    return from != null && to != null ? (price * from) / to : null;
  };
  const storeCurrencyEurRate = store.currency !== "EUR" ? eurRates.get(store.currency) ?? null : null;

  const costBySkuOrEan = new Map(costs.map((c) => [c.skuOrEan, c.cost]));
  const compByProduct = new Map<string, typeof competitorPrices>();
  for (const cp of competitorPrices) {
    if (!cp.productId) continue;
    const list = compByProduct.get(cp.productId) ?? [];
    list.push(cp);
    compByProduct.set(cp.productId, list);
  }

  const now = Date.now();
  const rule = {
    strategy: store.pricingStrategy as "undercut_min" | "match_min" | "undercut_avg",
    undercutPct: store.undercutPct,
    priceEnding: store.priceEnding,
    minMarginPct: store.minMarginPct,
  };

  const rows = products.map((product) => {
    // One offer per source: the cheapest in stock (a source can list the
    // same product twice); out-of-stock offers are shown but not priced on.
    const matches = [...(compByProduct.get(product.id) ?? [])].sort(
      (a, b) => Number(b.available) - Number(a.available) || a.price - b.price
    );
    const firstPerSource = new Map<string, (typeof matches)[number]>();
    for (const m of matches) if (!firstPerSource.has(m.sourceId)) firstPerSource.set(m.sourceId, m);
    const activeMatches = [...firstPerSource.values()].filter((m) => activeSourceIds.has(m.sourceId) && m.available);

    const ourMl = mlOf(product.variantTitle) ?? mlOf(product.title);
    const perMlOffers = [...(otherSizeByProduct.get(product.id) ?? []), ...matches.filter((m) => activeSourceIds.has(m.sourceId))]
      .map((m) => ({ ml: m.ml, available: m.available, price: toStoreCurrency(m.price, m.currency) }))
      .filter((o): o is { ml: number | null; available: boolean; price: number } => o.price != null);
    const perMl = perMlPrice(ourMl, perMlOffers);
    const cost =
      (product.sku ? costBySkuOrEan.get(product.sku) : undefined) ??
      (product.barcode ? costBySkuOrEan.get(product.barcode) : undefined) ??
      null;

    const suggestion = computeSuggestion({
      ourPrice: product.price,
      competitorPrices: activeMatches.map((m) => m.price),
      cost,
      rule,
      noCostFloorPct: env.noCostFloorPct,
    });

    const sourcePrices: Record<
      string,
      {
        price: number;
        currency: string;
        eurPrice: number | null;
        url: string | null;
        fetchedAt: string;
        stale: boolean;
        isManual: boolean;
        available: boolean;
        matchHow: string | null;
      }
    > = {};
    for (const m of firstPerSource.values()) {
      const rate = m.currency !== "EUR" ? eurRates.get(m.currency) ?? null : null;
      sourcePrices[m.sourceId] = {
        price: m.price,
        currency: m.currency,
        eurPrice: rate != null ? m.price * rate : null,
        url: m.url,
        fetchedAt: m.fetchedAt.toISOString(),
        stale: now - m.fetchedAt.getTime() > STALE_AFTER_MS,
        isManual: m.isManual,
        available: m.available,
        matchHow: m.matchHow,
      };
    }

    const deltaPct = suggestion.minComp != null ? ((product.price - suggestion.minComp) / suggestion.minComp) * 100 : null;

    return {
      productId: product.id,
      shopifyProductId: product.shopifyProductId,
      shopifyVariantId: product.shopifyVariantId,
      title: product.title,
      variantTitle: product.variantTitle,
      variantPosition: product.variantPosition,
      vendor: product.vendor,
      handle: product.handle,
      sku: product.sku,
      barcode: product.barcode,
      imageUrl: product.imageUrl,
      tags: product.tags ? product.tags.split(",") : [],
      categoryIds: categoryIdsByProduct.get(product.id) ?? [],
      cost,
      ourPrice: product.price,
      compareAtPrice: product.compareAtPrice,
      inventoryQuantity: product.inventoryQuantity,
      priority: product.priority,
      sourcePrices,
      matchedSourceCount: activeMatches.length,
      minComp: suggestion.minComp,
      avgComp: suggestion.avgComp,
      deltaPct,
      suggested: suggestion.suggested,
      recommendedComparePrice: null,
      floor: suggestion.floor,
      flag: suggestion.flag,
      activatedAt: product.activatedAt ? product.activatedAt.toISOString() : null,
      ourMl,
      perMl,
    };
  });

  res.json({
    sources: sources.map((s) => ({ id: s.id, label: s.label, type: s.type, active: s.active, degraded: s.degraded, lastRefreshedAt: s.lastRefreshedAt })),
    categories,
    rows,
    formula: null,
    storeCurrencyEurRate,
  });
});

async function sendCodPricingTable(
  res: Response,
  store: {
    id: string;
    pricingProfile: string;
    currency: string;
    markdownEnabled: boolean;
    markdownCollectionId: string | null;
    markdownAfterDays: number;
    markdownCeilingPct: number;
  }
) {
  const storeCurrencyEurRate =
    store.currency !== "EUR" ? (await getRatesTo([store.currency], "EUR")).get(store.currency) ?? null : null;
  const [products, costs, config, productCategories, brands, categories] = await Promise.all([
    prisma.product.findMany({ where: { storeId: store.id }, orderBy: { title: "asc" } }),
    prisma.cost.findMany({ where: { storeId: store.id } }),
    prisma.codFormulaConfig.upsert({ where: { storeId: store.id }, create: { storeId: store.id }, update: {} }),
    // Covers two independent fallbacks: costFor below (a manually-set
    // category acquisition cost, for a product with no SKU/EAN row in
    // Cost) and basePriceFor below (a product's suggested base/compare-at
    // price, placed inside its category's manually-set min/max range).
    prisma.productCategory.findMany({
      where: { product: { storeId: store.id } },
      select: {
        productId: true,
        categoryId: true,
        category: { select: { baseMinPrice: true, baseMaxPrice: true, categoryCost: { select: { cost: true } } } },
      },
    }),
    prisma.brand.findMany({ where: { storeId: store.id } }),
    prisma.category.findMany({ where: { storeId: store.id }, select: { id: true, title: true }, orderBy: { title: "asc" } }),
  ]);

  const costBySkuOrEan = new Map(costs.map((c) => [c.skuOrEan, c.cost]));
  const categoryCostsByProduct = new Map<string, number[]>();
  const categoryIdsByProduct = new Map<string, string[]>();
  for (const pc of productCategories) {
    const idList = categoryIdsByProduct.get(pc.productId) ?? [];
    idList.push(pc.categoryId);
    categoryIdsByProduct.set(pc.productId, idList);

    if (pc.category.categoryCost == null) continue;
    const costList = categoryCostsByProduct.get(pc.productId) ?? [];
    costList.push(pc.category.categoryCost.cost);
    categoryCostsByProduct.set(pc.productId, costList);
  }

  const costFor = (product: (typeof products)[number]): { cost: number | null; fromCategory: boolean } => {
    const skuCost =
      (product.sku ? costBySkuOrEan.get(product.sku) : undefined) ??
      (product.barcode ? costBySkuOrEan.get(product.barcode) : undefined) ??
      null;
    if (skuCost != null) return { cost: skuCost, fromCategory: false };
    const catCosts = categoryCostsByProduct.get(product.id);
    if (catCosts && catCosts.length > 0) {
      // A product in more than one category with a cost set (rare, but
      // Shopify collections aren't mutually exclusive) averages them rather
      // than picking one arbitrarily.
      return { cost: catCosts.reduce((a, b) => a + b, 0) / catCosts.length, fromCategory: true };
    }
    return { cost: null, fromCategory: false };
  };

  const knownCosts = products.map((p) => costFor(p).cost).filter((c): c is number => c != null);
  const avgCost = knownCosts.length > 0 ? knownCosts.reduce((a, b) => a + b, 0) / knownCosts.length : 0;

  const scenarios = parseScenarios(config);
  const scenario = pickScenario(scenarios, config.pricingScenario);
  const { k, reason } = computeK(config, avgCost, scenario);

  // Per category with BOTH baseMinPrice and baseMaxPrice set: the min/max
  // coefficient among the brands that actually sell in it — the range the
  // coefficient normalization below (rawBasePriceFromCoefficient) is scaled
  // against, so a category is always spanned by the brands really in it,
  // not the store's full coefficient scale.
  const vendorById = new Map(products.map((p) => [p.id, p.vendor]));
  const coefficientByVendor = new Map(brands.map((b) => [b.vendor, b.coefficient]));
  const categoryVendorsById = new Map<string, Set<string>>();
  const categoryRangeById = new Map<string, { min: number; max: number }>();
  for (const pc of productCategories) {
    if (pc.category.baseMinPrice == null || pc.category.baseMaxPrice == null) continue;
    categoryRangeById.set(pc.categoryId, { min: pc.category.baseMinPrice, max: pc.category.baseMaxPrice });
    const vendor = vendorById.get(pc.productId);
    if (!vendor) continue;
    const set = categoryVendorsById.get(pc.categoryId) ?? new Set<string>();
    set.add(vendor);
    categoryVendorsById.set(pc.categoryId, set);
  }
  const categoryCoeffRangeById = new Map<string, { lo: number; hi: number }>();
  for (const [categoryId, vendors] of categoryVendorsById) {
    const coeffs = [...vendors].map((v) => coefficientByVendor.get(v)).filter((c): c is number => c != null);
    if (coeffs.length === 0) continue;
    categoryCoeffRangeById.set(categoryId, { lo: Math.min(...coeffs), hi: Math.max(...coeffs) });
  }

  // Null unless the product's own vendor has a coefficient AND at least one
  // of its categories has both a base-price range and its own resolvable
  // coefficient range — same "blank until configured" rule costFor uses for
  // acquisition cost, deliberately not falling back to the old flat
  // price/(1-discountPct) markup. `reason` explains a null result so the
  // Pricing table can tell an admin WHICH missing input to go fill in,
  // instead of just a bare "—" that looks identical whether the category
  // range, the brand coefficient, or both are the thing still unset.
  const basePriceFor = (product: (typeof products)[number]): { price: number | null; reason: string | null } => {
    if (!product.vendor) return { price: null, reason: "Продуктът няма зададен vendor/бранд." };
    const coefficient = coefficientByVendor.get(product.vendor);
    if (coefficient == null) {
      return { price: null, reason: `Бранд "${product.vendor}" няма зададен коефициент в таб Марки.` };
    }
    const categoryIds = categoryIdsByProduct.get(product.id) ?? [];
    const raws: number[] = [];
    for (const categoryId of categoryIds) {
      const range = categoryRangeById.get(categoryId);
      const coeffRange = categoryCoeffRangeById.get(categoryId);
      if (!range || !coeffRange) continue;
      raws.push(rawBasePriceFromCoefficient(range.min, range.max, coefficient, coeffRange.lo, coeffRange.hi));
    }
    if (raws.length === 0) {
      return {
        price: null,
        reason:
          categoryIds.length === 0
            ? "Продуктът не е в никоя синхронизирана категория (колекция)."
            : "Никоя от категориите на продукта няма зададени базова цена min–max.",
      };
    }
    return { price: roundCharmPrice(raws.reduce((a, b) => a + b, 0) / raws.length), reason: null };
  };

  const now = new Date();

  const rows = products.map((product) => {
    const { cost, fromCategory } = costFor(product);
    const recommendedPrice = cost != null ? priceFromCost(cost, k, config.roundStep) : null;
    const tags = product.tags ? product.tags.split(",").filter(Boolean) : [];
    const discountTagged = tags.some((t) => t.trim().toLowerCase() === config.discountTag.trim().toLowerCase());
    const deltaPct = recommendedPrice != null ? ((product.price - recommendedPrice) / recommendedPrice) * 100 : null;

    const isInMarkdownCollection =
      store.markdownEnabled &&
      store.markdownCollectionId != null &&
      (categoryIdsByProduct.get(product.id) ?? []).includes(store.markdownCollectionId);
    const markdown = computeMarkdown({
      isInMarkdownCollection,
      activatedAt: product.activatedAt,
      currentPrice: product.price,
      formulaRecommendedPrice: recommendedPrice,
      afterDays: store.markdownAfterDays,
      ceilingPct: store.markdownCeilingPct,
      now,
    });

    // A product priced off a shared category-average cost (fromCategory)
    // would otherwise suggest the EXACT same price as every other product
    // in that category — confirmed live on a whole "Шапки" category costed
    // off one shared 25€ average, all suggesting 79.90€. Spread across
    // [recommendedPrice, recommendedPrice×1.15] instead, per DISTINCT
    // PRODUCT — keyed on shopifyProductId, not product.id (our own variant-
    // grain row id) — confirmed live: keying on product.id gave a T-shirt's
    // five size variants five different suggested prices, when they're all
    // the same physical product and should show one. Never applied to a
    // product with its own real SKU cost, which already varies naturally;
    // and never touches `floor`/deltaPct/flag below, which stay anchored to
    // the true formula price.
    const variedPrice =
      recommendedPrice != null && fromCategory
        ? varyPriceForSharedCost(recommendedPrice, product.shopifyProductId)
        : recommendedPrice;

    // A markdown-eligible row overrides BOTH the price suggestion (down to
    // the ceiling) and the compare-at suggestion (up to the product's real
    // original price, priceAtActivation) — the same two fields the existing
    // single/bulk Publish buttons already publish together, so "publish"
    // for one of these rows means exactly "show 140 crossed out, 91.90 live"
    // with no separate markdown-specific action needed.
    const preSaleSuggested = markdown.eligible ? markdown.suggestedPrice : variedPrice;
    const baseFromCoefficient = basePriceFor(product);
    // The compare-at suggestion is computed off preSaleSuggested's own
    // inputs (markdown vs. the coefficient-based base price), NOT touched
    // by the sale cut below — a SALE tag discounts the SELLING price
    // further, it never lowers the crossed-out "was" price.
    const recommendedComparePrice = markdown.eligible ? product.priceAtActivation : baseFromCoefficient.price;
    const recommendedComparePriceReason = markdown.eligible ? null : baseFromCoefficient.reason;

    // "c_sale"-tagged (config.discountTag) items get an EXTRA cut on top of
    // whatever's already suggested — the normal formula price, or the
    // markdown ceiling if that's already kicked in — never below the
    // product's own acquisition cost. See applySaleDiscount's own comment.
    const coefficient = product.vendor ? coefficientByVendor.get(product.vendor) ?? null : null;
    const sale = discountTagged
      ? applySaleDiscount(preSaleSuggested, coefficient, cost, config.saleDiscountMinPct, config.saleDiscountMaxPct)
      : { applied: false, discountPct: null, preSalePrice: null, price: null };
    const suggested = sale.applied && sale.price != null ? sale.price : preSaleSuggested;

    return {
      productId: product.id,
      shopifyProductId: product.shopifyProductId,
      shopifyVariantId: product.shopifyVariantId,
      title: product.title,
      variantTitle: product.variantTitle,
      variantPosition: product.variantPosition,
      vendor: product.vendor,
      handle: product.handle,
      sku: product.sku,
      barcode: product.barcode,
      imageUrl: product.imageUrl,
      tags,
      categoryIds: categoryIdsByProduct.get(product.id) ?? [],
      discountTagged,
      cost,
      costFromCategory: fromCategory,
      ourPrice: product.price,
      compareAtPrice: product.compareAtPrice,
      inventoryQuantity: product.inventoryQuantity,
      priority: product.priority,
      activatedAt: product.activatedAt ? product.activatedAt.toISOString() : null,
      sourcePrices: {},
      matchedSourceCount: 0,
      minComp: null,
      avgComp: null,
      deltaPct,
      suggested,
      recommendedComparePrice,
      recommendedComparePriceReason,
      floor: recommendedPrice ?? 0,
      flag: cost == null ? "no-data" : flagForPrice(product.price, recommendedPrice),
      markdownEligible: markdown.eligible,
      daysSinceActive: markdown.daysSinceActive,
      saleDiscountApplied: sale.applied && sale.price != null,
      saleDiscountPct: sale.applied ? sale.discountPct : null,
      salePreDiscountPrice: sale.applied ? sale.preSalePrice : null,
    };
  });

  res.json({
    sources: [],
    categories,
    rows,
    formula: { config, avgCost, k, reason, scenario: scenario.key },
    storeCurrencyEurRate,
  });
}
