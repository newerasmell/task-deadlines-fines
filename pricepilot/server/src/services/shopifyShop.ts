// Reads a competitor's PUBLIC Shopify storefront — free, no key, nothing
// the shop hasn't published for every visitor: meta.json (name, currency),
// products.json (the whole catalog, 250 a page, no barcodes) and, for one
// product, the shop's own search plus that product's .js (which has the
// barcode). Only ever called when a person asks (see marketCheck.ts).
import { MarketError, offersOf, type Offer, type ShopifyProduct } from "../lib/marketMatch";
import { sleep } from "../lib/httpClient";

const TIMEOUT_MS = 20000;
const PAGE = 250;
const MAX_PAGES = 60; // 15,000 products — far more than a shop of ours' size
const USER_AGENT = "Mozilla/5.0 (compatible; PricePilot price-check)";

async function getJson(url: string): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      redirect: "follow",
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch (err) {
    const host = new URL(url).host;
    const why = err instanceof Error && err.name === "AbortError" ? "изтече времето" : "няма връзка";
    throw new MarketError(`${host} не отговаря (${why}).`);
  } finally {
    clearTimeout(timer);
  }
}

/** The shop's currency and name; a shop that isn't on Shopify (or hides its catalog) says so. */
export async function shopInfo(domain: string): Promise<{ name: string; currency: string }> {
  const { status, body } = await getJson(`https://${domain}/meta.json`);
  const data = status === 200 && body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  if (!data || typeof data.currency !== "string" || !data.currency) {
    throw new MarketError(
      `${domain} не е магазин на Shopify или не показва каталога си. Сайтове извън Shopify идват в стъпка 2.`
    );
  }
  return { name: typeof data.name === "string" && data.name ? data.name : domain, currency: data.currency.toUpperCase() };
}

/** Every offer of the shop, page by page. */
export async function readCatalog(domain: string, pauseMs = 500): Promise<Offer[]> {
  const out: Offer[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `https://${domain}/products.json?limit=${PAGE}&page=${page}`;
    let res = await getJson(url);
    if (res.status === 429) {
      // The shop asks us to slow down: once more after a pause.
      await sleep(5000);
      res = await getJson(url);
    }
    if (res.status !== 200) throw new MarketError(`${domain} отговори с HTTP ${res.status} на страница ${page} от каталога.`);
    const products = ((res.body as { products?: ShopifyProduct[] } | null)?.products ?? []) as ShopifyProduct[];
    for (const p of products) out.push(...offersOf(p));
    if (products.length < PAGE) return out;
    await sleep(pauseMs);
  }
  return out;
}

/** The shop's own search for one product, each hit read on its own page (with its barcode). */
export async function searchShop(domain: string, query: string, limit = 6): Promise<Offer[]> {
  const params = new URLSearchParams({ q: query, "resources[type]": "product", "resources[limit]": String(limit) });
  const res = await getJson(`https://${domain}/search/suggest.json?${params}`);
  if (res.status !== 200) throw new MarketError(`Търсенето в ${domain} отговори с HTTP ${res.status}.`);
  const hits =
    ((res.body as { resources?: { results?: { products?: { handle?: string }[] } } } | null)?.resources?.results
      ?.products ?? []) as { handle?: string }[];
  const out: Offer[] = [];
  for (const hit of hits.slice(0, limit)) {
    if (!hit.handle) continue;
    const page = await getJson(`https://${domain}/products/${encodeURIComponent(hit.handle)}.js`);
    if (page.status === 200 && page.body) out.push(...offersOf(page.body as ShopifyProduct));
  }
  return out;
}
