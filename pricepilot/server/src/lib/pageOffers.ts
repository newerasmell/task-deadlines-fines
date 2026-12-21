// Offers read from a web page of a site that is not on Shopify (market
// check, step 2): the site's own structured product data (schema.org
// JSON-LD — Product, its offers/variants, AggregateOffer on comparison
// sites, ItemList on search pages), or what Firecrawl's AI read off the
// page. Only site-authored prices are trusted — no scanning text for
// price-looking numbers (see htmlPriceParser.ts for why).
import { isTester, mlOf, type Offer } from "./marketMatch";

type Json = Record<string, unknown>;

function asArray<T>(v: T | T[] | null | undefined): T[] {
  return v == null ? [] : Array.isArray(v) ? v : [v];
}

function isType(node: Json, type: string): boolean {
  return asArray(node["@type"] as string | string[]).some((t) => String(t).toLowerCase() === type.toLowerCase());
}

function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v !== "string") return null;
  let s = v.replace(/[^\d.,]/g, "");
  // „1.234,56“ / „1,234.56“ / „59,90“
  if (s.includes(",") && s.includes(".")) s = s.lastIndexOf(",") > s.lastIndexOf(".") ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  else s = s.replace(",", ".");
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function text(v: unknown): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && typeof (v as Json).name === "string") return (v as Json).name as string;
  return "";
}

function absolute(url: unknown, base: string): string | undefined {
  if (typeof url !== "string" || !url) return undefined;
  try {
    return new URL(url, base).toString();
  } catch {
    return undefined;
  }
}

function availability(v: unknown): boolean {
  const s = String(v ?? "").toLowerCase();
  return !(s.includes("outofstock") || s.includes("soldout") || s.includes("discontinued"));
}

function gtin(node: Json): string | null {
  for (const k of ["gtin13", "gtin", "gtin14", "gtin12", "gtin8", "ean"]) {
    const v = node[k];
    if (typeof v === "string" || typeof v === "number") {
      const d = String(v).replace(/\D/g, "");
      if (d.length >= 8) return d;
    }
  }
  return null;
}

/** Every JSON-LD node on the page, @graph, ItemList entries and ProductGroup variants flattened. */
function jsonLdNodes(html: string): Json[] {
  const out: Json[] = [];
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    const n = node as Json;
    out.push(n);
    if (n["@graph"]) visit(n["@graph"]);
    if (isType(n, "ItemList")) for (const el of asArray(n.itemListElement as unknown[])) visit((el as Json)?.item ?? el);
    // ProductGroup: each size is its own Product (with its own EAN); the brand often sits on the group.
    for (const v of asArray(n.hasVariant as Json[])) {
      if (v && typeof v === "object") visit(v.brand || !n.brand ? v : { ...v, brand: n.brand });
    }
  };
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      visit(JSON.parse(m[1].trim()));
    } catch {
      // not valid JSON — skip this block
    }
  }
  return out;
}

/** The products a page describes in JSON-LD, one offer per priced variant. */
export function offersFromJsonLd(html: string, pageUrl: string): Offer[] {
  const out: Offer[] = [];
  for (const node of jsonLdNodes(html)) {
    if (!isType(node, "Product")) continue;
    const name = text(node.name);
    if (!name) continue;
    const vendor = text(node.brand);
    const productUrl = absolute(node.url, pageUrl) ?? pageUrl;
    const productGtin = gtin(node);
    for (const o of asArray(node.offers as Json | Json[])) {
      if (!o || typeof o !== "object") continue;
      // AggregateOffer (comparison sites): the lowest price across shops.
      const price = num(o.price) ?? num(o.lowPrice) ?? num((o.priceSpecification as Json | undefined)?.price);
      if (price == null) continue;
      const offerName = text(o.name) || text((o.itemOffered as Json | undefined)?.name);
      const title = offerName && offerName !== name ? `${name} · ${offerName}` : name;
      const offerUrl = absolute(o.url, pageUrl) ?? productUrl;
      out.push({
        variantId: `${offerUrl}|${title}`, // the same on every read: the offer's identity

        handle: "",
        title,
        vendor,
        barcode: gtin(o) ?? productGtin,
        ml: mlOf(offerName) ?? mlOf(name),
        tester: isTester(title),
        price: Math.round(price * 100) / 100,
        available: availability(o.availability),
        url: offerUrl,
        currency: typeof o.priceCurrency === "string" ? o.priceCurrency.toUpperCase() : undefined,
      });
    }
  }
  return out;
}

/** What Firecrawl's AI is asked to read off a page that has no structured data. */
export const AI_EXTRACT = {
  prompt:
    "List every product offer on this page: full product name with brand, size in ml if shown, price as a number, currency code, product page URL, whether it is in stock, and the EAN/barcode if shown. Do not invent values.",
  schema: {
    type: "object",
    properties: {
      products: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            brand: { type: "string" },
            ml: { type: "number" },
            price: { type: "number" },
            currency: { type: "string" },
            url: { type: "string" },
            inStock: { type: "boolean" },
            ean: { type: "string" },
          },
          required: ["name", "price"],
        },
      },
    },
    required: ["products"],
  },
};

export function offersFromAi(json: unknown, pageUrl: string): Offer[] {
  const products = asArray(((json as Json | null)?.products ?? []) as Json[]);
  const out: Offer[] = [];
  products.forEach((p) => {
    const name = text(p.name);
    const price = num(p.price);
    if (!name || price == null) return;
    const ml = typeof p.ml === "number" && p.ml > 0 ? p.ml : mlOf(name);
    const title = ml && !mlOf(name) ? `${name} ${ml} ml` : name;
    const ean = typeof p.ean === "string" ? p.ean.replace(/\D/g, "") : "";
    out.push({
      variantId: `${absolute(p.url, pageUrl) ?? pageUrl}|${title}`,
      handle: "",
      title,
      vendor: text(p.brand),
      barcode: ean.length >= 8 ? ean : null,
      ml,
      tester: isTester(name),
      price: Math.round(price * 100) / 100,
      available: p.inStock !== false,
      url: absolute(p.url, pageUrl) ?? pageUrl,
      currency: typeof p.currency === "string" && /^[A-Za-z]{3}$/.test(p.currency) ? p.currency.toUpperCase() : undefined,
    });
  });
  return out;
}
