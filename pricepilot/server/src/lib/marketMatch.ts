// Competitors' prices from Shopify shops: which of a competitor's offers is
// the same product as one of ours. Pure functions only (no network, no DB)
// so they can be tested on their own — see marketMatch.test.ts.
//
// Ported from the first version (perfume-import, decisions #54). Nothing
// here guesses: an offer whose name has a word ours doesn't („for Her“,
// „Gift Set“) is another product, and so is one with another concentration
// („Aventus Cologne“ is not „Aventus“) or a tester against a full bottle.

export type MatchHow = "ean" | "same" | "other_size";

/** Lower case, accents off, punctuation as spaces: „L'Homme Idéal“ -> „l homme ideal“. */
export function plain(text: string | null | undefined): string {
  return String(text ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

// Greek or Cyrillic words in a title are description („για άνδρες“,
// „за мъже“), not the product's name.
const NON_LATIN = /[\u0370-\u03ff\u0400-\u04ff]/;

function latinWords(text: string | null | undefined): string[] {
  const kept = String(text ?? "")
    .split(/\s+/)
    .filter((w) => !NON_LATIN.test(w))
    .join(" ");
  return plain(kept).replace(CONCENTRATION_PHRASES, " ").split(" ").filter(Boolean);
}

// Words that say nothing about which product it is: concentrations, sizes,
// the decant words of our markets and the usual marketing words. A word not
// here that one side has and the other doesn't makes it another product.
const GENERIC = new Set(
  `de du la le l parfum perfume parfem parfema parfemska voda toilette cologne edp edt edc extrait
  spray vapo vaporisateur natural ml tester decant decants dekant dekanti odstrik odstrek odstrekk uzorak vzorek
  vzorky sample samples atomizer atomiser travel refillable refill fragrance fragrances for pour men man mens
  women woman womens unisex new original authentic size sizes bottle the and
  za muskarce muskarca zene zenu zensko musko muski zenski damska damsky damski panska pansky pro muze zeny
  dla mezczyzn kobiet ferfi noi ferfiaknak noknek toaletna toaletni parfemova parfemovy parfimirana parfumska
  kolonjska kolnska kolinska extrakt woda toaletowa perfumowana`
    .split(/\s+/)
    .filter(Boolean)
);
// Not „eau“ on its own: „Eau Sauvage“ is another perfume than „Sauvage“ —
// only the whole concentration phrases below are taken out of a name.

const SIZE_WORD = /^\d+(ml)?$/; // „100“, „100ml“ once punctuation is gone

// On the plain (lower-case, accent-free) text; English and our markets' words
// (HR/SI/CZ/SK/PL): „toaletna voda“ = EDT, „parfémový extrakt“ = extrait…
const CONCENTRATION: [RegExp, string][] = [
  [/\bextrait\b|\bextrakt\b/, "EXTRAIT"],
  [/\belixir\b/, "ELIXIR"],
  [/\beau de parfum\b|\bedp\b|\bparfemska voda\b|\bparfimirana voda\b|\bparfumska voda\b|\bparfemova voda\b|\bwoda perfumowana\b/, "EDP"],
  [/\beau de toilette\b|\bedt\b|\btoaletna voda\b|\btoaletni voda\b|\bwoda toaletowa\b/, "EDT"],
  [/\beau de cologne\b|\bedc\b|\bcologne\b|\bkolonjska voda\b|\bkolnska voda\b|\bkolinska voda\b|\bwoda kolonska\b/, "EDC"], // „Aventus Cologne“ is not Aventus
  [/\bparfum\b|\bparfem\b|\bpure perfume\b/, "PARFUM"],
];

// Whole phrases taken out of a name before its words are compared.
const CONCENTRATION_PHRASES =
  /\b(eau de parfum|eau de toilette|eau de cologne|extrait de parfum|parfemska voda|parfimirana voda|parfumska voda|parfemova voda|toaletna voda|toaletni voda|kolonjska voda|kolnska voda|kolinska voda|woda perfumowana|woda toaletowa|woda kolonska)\b/g;

export function concentration(text: string | null | undefined): string | null {
  const p = plain(text);
  for (const [pattern, code] of CONCENTRATION) if (pattern.test(p)) return code;
  return null;
}

const ML = /(\d+(?:[.,]\d+)?)\s*ml\b/i;

export function mlOf(text: string | null | undefined): number | null {
  const m = String(text ?? "").match(ML);
  if (!m) return null;
  const n = Number(m[1].replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : null;
}

// \b doesn't see Cyrillic letters as word characters in JS, hence \p{L}.
const TESTER = /(^|[^\p{L}])(tester|тестер)([^\p{L}]|$)/iu;

export function isTester(text: string | null | undefined): boolean {
  return TESTER.test(String(text ?? ""));
}

function nameWords(title: string, vendor: string | null | undefined, moreBrands?: string | null): Set<string> {
  const skip = new Set([...plain(vendor).split(" "), ...plain(moreBrands).split(" ")].filter(Boolean));
  return new Set(
    latinWords(title).filter((w) => w.length > 1 && !GENERIC.has(w) && !skip.has(w) && !SIZE_WORD.test(w))
  );
}

/** The words that name a brand: „Christian Dior“ -> christian, dior. */
function brandWords(brand: string): string[] {
  return plain(brand)
    .split(" ")
    .filter((w) => w.length >= 4 && !GENERIC.has(w));
}

/** The brand is in the text: whole, or by one word of it („Dior“ ↔ „Christian Dior“). */
export function brandIn(brand: string, text: string): boolean {
  const p = ` ${plain(text)} `;
  const b = plain(brand);
  if (b && p.includes(` ${b} `)) return true;
  const words = new Set(p.trim().split(" "));
  return brandWords(brand).some((w) => words.has(w));
}

function digits(ean: string | null | undefined): string {
  return String(ean ?? "").replace(/\D/g, "").replace(/^0+/, "");
}

/** One of our variants, as much as matching needs. */
export interface Ours {
  brand: string;
  title: string;
  ml: number | null;
  tester: boolean;
  ean: string;
  words: Set<string>;
  concentration: string | null;
}

/** Shopify's placeholder for a product with no real options. */
function realVariantTitle(v: string | null | undefined): string {
  const s = String(v ?? "").trim();
  return s === "" || s === "Default Title" ? "" : s;
}

export function ours(p: { title: string; variantTitle?: string | null; vendor: string | null; barcode?: string | null }): Ours {
  const variant = realVariantTitle(p.variantTitle);
  const title = variant ? `${p.title} ${variant}` : p.title;
  return {
    brand: plain(p.vendor),
    title,
    ml: mlOf(variant) ?? mlOf(p.title),
    tester: isTester(title),
    ean: digits(p.barcode),
    words: nameWords(title, p.vendor),
    concentration: concentration(title),
  };
}

export interface Offer {
  variantId: string;
  handle: string;
  title: string; // product title, plus „ · <variant>“ for a real variant
  vendor: string;
  barcode: string | null;
  ml: number | null;
  tester: boolean;
  price: number;
  available: boolean;
  url?: string; // set for offers read from a page (non-Shopify sites)
  currency?: string; // when the page names its own currency
}

interface ShopifyVariant {
  id?: number | string;
  title?: string | null;
  price?: string | number | null;
  barcode?: string | null;
  available?: boolean;
}

export interface ShopifyProduct {
  title?: string | null;
  handle?: string | null;
  vendor?: string | null;
  tags?: string[] | string | null;
  variants?: ShopifyVariant[] | null;
}

/** A Shopify product (from products.json or a product's .js) as one offer per variant with a price. */
export function offersOf(product: ShopifyProduct): Offer[] {
  const title = String(product.title ?? "");
  const tags = Array.isArray(product.tags) ? product.tags : String(product.tags ?? "").split(",");
  const productTester = isTester(title) || tags.some((t) => isTester(t));
  const out: Offer[] = [];
  for (const v of product.variants ?? []) {
    // products.json gives "60.90", a product's .js gives cents (6090).
    const amount = typeof v.price === "number" ? v.price / 100 : Number(v.price);
    if (v.price == null || v.price === "" || !Number.isFinite(amount)) continue;
    const name = realVariantTitle(v.title);
    const barcode = v.barcode ? String(v.barcode).trim() : "";
    out.push({
      variantId: String(v.id),
      handle: String(product.handle ?? ""),
      title: name ? `${title} · ${name}` : title,
      vendor: String(product.vendor ?? ""),
      barcode: barcode || null,
      ml: mlOf(name) ?? mlOf(title),
      tester: productTester || isTester(name),
      price: Math.round(amount * 100) / 100,
      available: v.available ?? true,
    });
  }
  return out;
}

/**
 * How an offer is the same product as ours: by EAN, by name and size, or by
 * name in another size (only good for a price per ml); null when it is not.
 * Two sides that both name no size at all (a shop that doesn't sell by ml)
 * count as the same size.
 */
export function match(our: Ours, offer: Offer): MatchHow | null {
  if (our.ean && offer.barcode && our.ean === digits(offer.barcode)) return "ean";
  if (our.tester !== offer.tester) return null;
  if (our.brand && !brandIn(our.brand, `${offer.vendor} ${offer.title}`)) return null;
  const theirs = concentration(offer.title);
  if (our.concentration && theirs && our.concentration !== theirs) return null;
  const words = nameWords(offer.title, offer.vendor, our.brand);
  if (our.words.size === 0 || words.size !== our.words.size) return null;
  for (const w of our.words) if (!words.has(w)) return null;
  if (our.ml != null && offer.ml != null) return Math.abs(our.ml - offer.ml) < 0.5 ? "same" : "other_size";
  if (our.ml == null && offer.ml == null) return "same";
  return null;
}

/** What to type into a shop's own search to find one of ours. */
export function searchQuery(our: Ours): string {
  const q = [our.brand, ...[...our.words].sort()].join(" ").trim();
  return q || our.title;
}

/**
 * What to type into a non-Shopify site's search: the brand and the name's
 * own words in their order, without concentration, gender or size words
 * („Christian Dior“ + „Eau Sauvage Eau de Toilette 100 ml“ ->
 * „christian dior eau sauvage“); `nameOnly` drops the brand, for a retry.
 */
export function siteQuery(p: { title: string; vendor: string | null }, nameOnly = false): string {
  const brand = plain(p.vendor);
  const brandSet = new Set(brand.split(" "));
  const words = latinWords(p.title).filter((w) => !GENERIC.has(w) && !SIZE_WORD.test(w) && w.length > 1 && !brandSet.has(w));
  return (nameOnly ? words : [brand, ...words]).join(" ").trim() || p.title;
}

/** Decants and minis (up to 25 ml) are compared among themselves, not with full bottles. */
export function isSmall(ml: number): boolean {
  return ml <= 25;
}

/**
 * The market's price for our size from offers in other sizes: our ml times
 * the median price per ml of the available offers of the same kind (decant
 * or full bottle). Prices must already be in one currency.
 */
export function perMlPrice(ourMl: number | null, offers: { ml: number | null; price: number; available: boolean }[]): {
  price: number;
  count: number;
} | null {
  if (!ourMl) return null;
  const perMl = offers
    .filter((o) => o.available && o.ml && isSmall(o.ml) === isSmall(ourMl))
    .map((o) => o.price / (o.ml as number))
    .sort((a, b) => a - b);
  if (perMl.length === 0) return null;
  const mid = Math.floor(perMl.length / 2);
  const median = perMl.length % 2 ? perMl[mid] : (perMl[mid - 1] + perMl[mid]) / 2;
  return { price: Math.round(median * ourMl * 100) / 100, count: perMl.length };
}

export class MarketError extends Error {}

/** „https://www.Shop.hr/collections/x“ -> „www.shop.hr“. */
export function domainOf(text: string): string {
  const host = String(text ?? "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .split("/")[0]
    .split("?")[0];
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/.test(host)) {
    throw new MarketError("Въведи адреса на магазина, напр. dekant.hr.");
  }
  return host;
}
