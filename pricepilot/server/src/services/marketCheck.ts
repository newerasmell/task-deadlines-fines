// „Провери пазара“: competitors' prices from Shopify shops, checked only by
// hand — nothing here runs on a timer (the scheduler skips shopify_json).
//
// - All products: every active shopify_json source of the store has its
//   whole public catalog read (products.json) and each offer matched
//   against our whole catalog. The source's offers are replaced by what was
//   read, so an offer the competitor no longer sells disappears.
// - Selected products / one product: each source's own search is asked for
//   each product, every hit read on its page (which has the barcode, so the
//   EAN can match). Only the offers found are added/updated; nothing else
//   of the source is touched.
//
// Matching happens here, while reading (lib/marketMatch.ts), and is stored
// on the offer (autoProductId / relatedProductIds) — resolveMatchesForStore
// keeps it unless a manual binding in Unmatched says otherwise.
import type { Product, Source, Store } from "@prisma/client";
import {
  concentration,
  domainOf,
  match,
  MarketError,
  ours as toOurs,
  plain,
  searchQuery,
  type MatchHow,
  type Offer,
  type Ours,
} from "../lib/marketMatch";
import { sleep } from "../lib/httpClient";
import { prisma } from "../lib/prisma";
import { buildFallbackMatchKey, normalizeBarcode } from "../lib/textNormalize";
import { resolveMatchesForStore } from "./matching";
import { readCatalog, searchShop, shopInfo } from "./shopifyShop";

const DEGRADE_AFTER_FAILURES = 3;
const HISTORY_KEEP = 30;

export interface MarketReport {
  offersRead: number;
  matched: number;
  otherSize: number;
  unmatched: number;
}

export interface MarketJob {
  kind: "all" | "selected";
  running: boolean;
  startedAt: string;
  finishedAt: string | null;
  done: number;
  total: number;
  message: string;
  errors: string[];
  report: MarketReport | null;
}

interface OurItem {
  product: Product;
  ours: Ours;
}

interface OfferMatch {
  autoProductId: string | null;
  how: MatchHow | null;
  related: string[];
}

function offerKey(offer: Offer): string {
  return `sv:${offer.variantId}`;
}

function emptyReport(): MarketReport {
  return { offersRead: 0, matched: 0, otherSize: 0, unmatched: 0 };
}

function addReport(into: MarketReport, r: MarketReport) {
  into.offersRead += r.offersRead;
  into.matched += r.matched;
  into.otherSize += r.otherSize;
  into.unmatched += r.unmatched;
}

function toOurItems(products: Product[]): OurItem[] {
  return products.map((product) => ({ product, ours: toOurs(product) }));
}

/** Each offer against our products: the one it is (EAN first, then same name and size) and the ones it is in another size. */
export function matchOffers(offers: Offer[], items: OurItem[]): Map<string, OfferMatch> {
  // An offer can only be one of ours whose name words are all in its title,
  // so index ours by one of their words instead of trying every pair.
  const byWord = new Map<string, OurItem[]>();
  const byEan = new Map<string, OurItem[]>();
  for (const item of items) {
    const first = [...item.ours.words].sort()[0];
    if (first) byWord.set(first, [...(byWord.get(first) ?? []), item]);
    if (item.ours.ean) byEan.set(item.ours.ean, [...(byEan.get(item.ours.ean) ?? []), item]);
  }

  const pairs: { offer: Offer; item: OurItem; how: MatchHow }[] = [];
  for (const offer of offers) {
    const candidates = new Set<OurItem>();
    for (const w of new Set(plain(offer.title).split(" "))) for (const item of byWord.get(w) ?? []) candidates.add(item);
    const ean = (offer.barcode ?? "").replace(/\D/g, "").replace(/^0+/, "");
    if (ean) for (const item of byEan.get(ean) ?? []) candidates.add(item);
    for (const item of candidates) {
      const how = match(item.ours, offer);
      if (how) pairs.push({ offer, item, how });
    }
  }

  // A title with no concentration fits ours by default — but when the same
  // shop also has one naming exactly ours, the bare one is another version
  // (dekant.hr: „Dior Homme Parfum“ and „Dior Homme“, the EDT).
  const exactConc = new Set<string>(); // `${productId}` that have an offer with our very concentration
  for (const p of pairs) {
    if (p.how !== "ean" && p.item.ours.concentration && concentration(p.offer.title) === p.item.ours.concentration) {
      exactConc.add(p.item.product.id);
    }
  }
  const kept = pairs.filter(
    (p) => p.how === "ean" || !exactConc.has(p.item.product.id) || concentration(p.offer.title) != null
  );

  const out = new Map<string, OfferMatch>();
  for (const offer of offers) out.set(offerKey(offer), { autoProductId: null, how: null, related: [] });
  for (const { offer, item, how } of kept) {
    const m = out.get(offerKey(offer))!;
    if (how === "other_size") m.related.push(item.product.id);
    else if (!m.how || (how === "ean" && m.how !== "ean")) {
      m.autoProductId = item.product.id;
      m.how = how;
    }
  }
  return out;
}

/**
 * Bindings made in Unmatched before this check existed point at the old
 * key (barcode, or brand+name+ml text); move them to the offer's new key
 * so a full read doesn't drop them along with the old rows.
 */
async function carryOverManualBindings(sourceId: string, offers: Offer[]) {
  const legacy = await prisma.manualMatch.findMany({ where: { sourceId, NOT: { resolvedMatchKey: { startsWith: "sv:" } } } });
  if (legacy.length === 0) return;
  const byLegacyKey = new Map<string, string>();
  for (const o of offers) {
    const productTitle = o.title.split(" · ")[0];
    const key = o.barcode ? normalizeBarcode(o.barcode) : buildFallbackMatchKey(o.vendor, productTitle);
    if (!byLegacyKey.has(key)) byLegacyKey.set(key, offerKey(o));
  }
  for (const m of legacy) {
    const key = byLegacyKey.get(m.resolvedMatchKey);
    if (key) await prisma.manualMatch.update({ where: { id: m.id }, data: { resolvedMatchKey: key } });
  }
}

async function saveOffers(params: {
  source: Source;
  domain: string;
  currency: string;
  offers: Offer[];
  matches: Map<string, OfferMatch>;
  whole: boolean;
  onlyMatched: boolean;
}): Promise<MarketReport> {
  const { source, domain, currency, matches, whole, onlyMatched } = params;
  const report = emptyReport();

  const unique = new Map<string, Offer>();
  for (const o of params.offers) unique.set(offerKey(o), o);
  const offers = [...unique.values()].filter((o) => {
    const m = matches.get(offerKey(o));
    return !onlyMatched || (m && (m.autoProductId || m.related.length > 0));
  });

  const existing = await prisma.competitorPrice.findMany({
    where: whole ? { sourceId: source.id } : { sourceId: source.id, matchKey: { in: offers.map(offerKey) } },
  });
  const existingByKey = new Map(existing.map((r) => [r.matchKey, r]));

  const now = new Date();
  const ops = [];
  const priceChanged: string[] = [];
  for (const o of offers) {
    const key = offerKey(o);
    const m = matches.get(key) ?? { autoProductId: null, how: null, related: [] };
    report.offersRead++;
    if (m.autoProductId) report.matched++;
    else if (m.related.length > 0) report.otherSize++;
    else report.unmatched++;

    const before = existingByKey.get(key);
    const data = {
      productId: m.autoProductId, // the resolver below lets a manual binding win
      autoProductId: m.autoProductId,
      relatedProductIds: m.related.length > 0 ? m.related.join(",") : null,
      matchHow: m.how,
      competitorTitle: o.title,
      competitorSku: null,
      // products.json has no barcodes: keep one a product's page gave us earlier.
      competitorBarcode: o.barcode ?? before?.competitorBarcode ?? null,
      price: o.price,
      currency,
      url: `https://${domain}/products/${o.handle}?variant=${o.variantId}`,
      ml: o.ml,
      tester: o.tester,
      available: o.available,
      isManual: false,
      fetchedAt: now,
    };
    if (before) ops.push(prisma.competitorPrice.update({ where: { id: before.id }, data }));
    else ops.push(prisma.competitorPrice.create({ data: { ...data, sourceId: source.id, matchKey: key } }));
    if (!before || before.price !== o.price) {
      priceChanged.push(key);
      ops.push(prisma.competitorPriceHistory.create({ data: { sourceId: source.id, matchKey: key, price: o.price, fetchedAt: now } }));
    }
  }

  if (whole) {
    const seen = new Set(offers.map(offerKey));
    const gone = existing.filter((r) => !r.isManual && !seen.has(r.matchKey)).map((r) => r.matchKey);
    for (let i = 0; i < gone.length; i += 500) {
      const part = gone.slice(i, i + 500);
      ops.push(prisma.competitorPrice.deleteMany({ where: { sourceId: source.id, matchKey: { in: part } } }));
      ops.push(prisma.competitorPriceHistory.deleteMany({ where: { sourceId: source.id, matchKey: { in: part } } }));
    }
  }

  for (let i = 0; i < ops.length; i += 500) await prisma.$transaction(ops.slice(i, i + 500));

  // Keep the last HISTORY_KEEP prices per offer — only offers that just got a new one can be over.
  for (const key of priceChanged) {
    const old = await prisma.competitorPriceHistory.findMany({
      where: { sourceId: source.id, matchKey: key },
      orderBy: { fetchedAt: "desc" },
      skip: HISTORY_KEEP,
      select: { id: true },
    });
    if (old.length > 0) await prisma.competitorPriceHistory.deleteMany({ where: { id: { in: old.map((h) => h.id) } } });
  }
  return report;
}

/** One source's whole catalog, read and matched against all our products. Throws MarketError. */
export async function readShopifySource(store: Store, source: Source): Promise<MarketReport> {
  const domain = domainOf(source.baseUrl);
  const info = await shopInfo(domain);
  const offers = await readCatalog(domain);
  const products = await prisma.product.findMany({ where: { storeId: store.id } });
  const matches = matchOffers(offers, toOurItems(products));
  await carryOverManualBindings(source.id, offers);
  return saveOffers({ source, domain, currency: info.currency, offers, matches, whole: true, onlyMatched: false });
}

/** Some of our products, looked up through one source's own search. */
async function searchShopifySource(
  source: Source,
  groups: Product[][],
  onStep: () => void,
  errors: string[]
): Promise<MarketReport> {
  const domain = domainOf(source.baseUrl);
  const info = await shopInfo(domain);
  const report = emptyReport();
  for (const group of groups) {
    const items = toOurItems(group);
    try {
      const offers = await searchShop(domain, searchQuery(items[0].ours));
      const matches = matchOffers(offers, items);
      addReport(report, await saveOffers({ source, domain, currency: info.currency, offers, matches, whole: false, onlyMatched: true }));
    } catch (err) {
      // One product the shop couldn't answer for doesn't stop the others.
      errors.push(`${source.label} · ${group[0].title}: ${err instanceof Error ? err.message : "неизвестна грешка"}`);
    } finally {
      onStep();
    }
    await sleep(300);
  }
  return report;
}

async function markSource(source: Source, actor: string, result: { matched: number } | { error: string }) {
  if ("error" in result) {
    const failures = source.consecutiveFailures + 1;
    await prisma.source.update({
      where: { id: source.id },
      data: {
        lastRefreshedAt: new Date(),
        lastTriggeredBy: actor,
        consecutiveFailures: failures,
        degraded: failures >= DEGRADE_AFTER_FAILURES,
        lastError: result.error,
      },
    });
  } else {
    await prisma.source.update({
      where: { id: source.id },
      data: {
        lastRefreshedAt: new Date(),
        lastTriggeredBy: actor,
        lastMatchedCount: result.matched,
        consecutiveFailures: 0,
        degraded: false,
        lastError: null,
      },
    });
  }
}

// ---- jobs: one at a time per store, kept in memory (a restart forgets them; the data is already saved) ----

const jobs = new Map<string, MarketJob>();

export class MarketBusyError extends Error {}

export function marketJob(storeId: string): MarketJob | null {
  return jobs.get(storeId) ?? null;
}

export async function shopifySources(storeId: string): Promise<Source[]> {
  return prisma.source.findMany({ where: { storeId, type: "shopify_json", active: true }, orderBy: { createdAt: "asc" } });
}

function errorText(source: Source, err: unknown): string {
  const why = err instanceof MarketError ? err.message : err instanceof Error ? err.message : "неизвестна грешка";
  return `${source.label}: ${why}`;
}

function summary(kind: MarketJob["kind"], products: number | null, report: MarketReport, errors: string[]): string {
  const what = kind === "all" ? "Пазарът е проверен за всички продукти" : `Пазарът е проверен за ${products} продукта`;
  const parts = [
    `${what}: ${report.offersRead} оферти прочетени`,
    `${report.matched} съпоставени`,
    `${report.otherSize} само в друг размер`,
  ];
  if (kind === "all") parts.push(`${report.unmatched} несъпоставени`);
  return parts.join(", ") + (errors.length ? `. Грешки: ${errors.length}.` : ".");
}

/** Starts a check in the background and returns its job at once; throws MarketBusyError / MarketError. */
export async function startMarketCheck(storeId: string, actor: string, productIds?: string[]): Promise<MarketJob> {
  if (jobs.get(storeId)?.running) throw new MarketBusyError("Вече тече проверка на пазара за този магазин.");
  const store = await prisma.store.findUnique({ where: { id: storeId } });
  if (!store) throw new MarketError("Няма такъв магазин.");
  const sources = await shopifySources(storeId);
  if (sources.length === 0) {
    throw new MarketError("Няма активни Shopify конкуренти за този магазин. Добави ги в Магазини → Източници.");
  }

  let groups: Product[][] = [];
  if (productIds) {
    const picked = await prisma.product.findMany({ where: { storeId, id: { in: productIds } } });
    if (picked.length === 0) throw new MarketError("Не са избрани продукти.");
    // One search per Shopify product: its sizes are found together.
    const byProduct = new Map<string, Product[]>();
    for (const p of picked) byProduct.set(p.shopifyProductId, [...(byProduct.get(p.shopifyProductId) ?? []), p]);
    groups = [...byProduct.values()];
  }

  const kind: MarketJob["kind"] = productIds ? "selected" : "all";
  const job: MarketJob = {
    kind,
    running: true,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    done: 0,
    total: productIds ? groups.length * sources.length : sources.length,
    message: "Проверката тече…",
    errors: [],
    report: null,
  };
  jobs.set(storeId, job);

  void (async () => {
    const report = emptyReport();
    try {
      for (const source of sources) {
        try {
          const r = productIds
            ? await searchShopifySource(source, groups, () => job.done++, job.errors)
            : await readShopifySource(store, source);
          addReport(report, r);
          if (!productIds) {
            job.done++;
            await markSource(source, actor, { matched: r.matched });
          }
        } catch (err) {
          job.errors.push(errorText(source, err));
          if (!productIds) {
            job.done++;
            await markSource(source, actor, { error: errorText(source, err) });
          }
        }
      }
      await resolveMatchesForStore(storeId);
      job.message = summary(kind, groups.length, report, job.errors);
    } catch (err) {
      job.errors.push(err instanceof Error ? err.message : "неизвестна грешка");
      job.message = "Проверката спря с грешка.";
    } finally {
      job.report = report;
      job.running = false;
      job.finishedAt = new Date().toISOString();
    }
  })();

  return job;
}
