import assert from "node:assert/strict";
import { test } from "node:test";
import { match, ours } from "./marketMatch";
import { offersFromAi, offersFromJsonLd } from "./pageOffers";

const ld = (o: unknown) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;

test("a product page with its sizes as offers", () => {
  const html = ld({
    "@context": "https://schema.org",
    "@type": "Product",
    name: "Dior Sauvage Eau de Toilette",
    brand: { "@type": "Brand", name: "Dior" },
    gtin13: "3348901250146",
    offers: [
      { "@type": "Offer", name: "100 ml", price: "109,90", priceCurrency: "eur", availability: "https://schema.org/InStock" },
      { "@type": "Offer", name: "60 ml", price: "1.079,00", priceCurrency: "EUR", availability: "https://schema.org/OutOfStock", url: "/p/sauvage-60" },
    ],
  });
  const offers = offersFromJsonLd(html, "https://www.shop.hr/p/sauvage");
  assert.equal(offers.length, 2);
  assert.deepEqual(
    offers.map((o) => [o.price, o.ml, o.available, o.currency, o.barcode]),
    [
      [109.9, 100, true, "EUR", "3348901250146"],
      [1079, 60, false, "EUR", "3348901250146"],
    ]
  );
  assert.equal(offers[1].url, "https://www.shop.hr/p/sauvage-60");
  const our = ours({ title: "Sauvage EDT", variantTitle: "100 ml", vendor: "Christian Dior", barcode: null });
  assert.equal(match(our, offers[0]), "same");
  assert.equal(match(our, offers[1]), "other_size");
  // The offer key stays the same on the next read of the same page.
  assert.equal(offersFromJsonLd(html, "https://www.shop.hr/p/sauvage")[0].variantId, offers[0].variantId);
});

test("a search page (ItemList in @graph) and a comparison site's AggregateOffer", () => {
  const html =
    ld({
      "@graph": [
        {
          "@type": "ItemList",
          itemListElement: [
            { "@type": "ListItem", position: 1, item: { "@type": "Product", name: "Creed Aventus 100ml", url: "/aventus", offers: { "@type": "Offer", price: 289 } } },
            { "@type": "ListItem", position: 2, item: { "@type": "Product", name: "Creed Aventus for Her 75ml", url: "/her", offers: { "@type": "Offer", price: 250 } } },
          ],
        },
      ],
    }) + ld({ "@type": "Product", name: "Creed Aventus EDP 50 ml", offers: { "@type": "AggregateOffer", lowPrice: "199.5", highPrice: "260", offerCount: 12 } });
  const offers = offersFromJsonLd(html, "https://compare.gr/search?q=aventus");
  assert.deepEqual(offers.map((o) => [o.title, o.price, o.ml]), [
    ["Creed Aventus 100ml", 289, 100],
    ["Creed Aventus for Her 75ml", 250, 75],
    ["Creed Aventus EDP 50 ml", 199.5, 50],
  ]);
  const our = ours({ title: "Creed Aventus EDP", variantTitle: "100 ml", vendor: "Creed" });
  assert.deepEqual(offers.map((o) => match(our, o)), ["same", null, "other_size"]);
});

test("broken JSON-LD and pages without prices give nothing", () => {
  assert.deepEqual(offersFromJsonLd('<script type="application/ld+json">{not json</script>', "https://x.hr"), []);
  assert.deepEqual(offersFromJsonLd(ld({ "@type": "Product", name: "X", offers: { price: "" } }), "https://x.hr"), []);
  assert.deepEqual(offersFromJsonLd("<html>59,90 €</html>", "https://x.hr"), []); // never a price from plain text
});

test("what the AI read off a page", () => {
  const offers = offersFromAi(
    { products: [{ name: "Dior Sauvage EDT", brand: "Dior", ml: 100, price: 99.9, currency: "eur", url: "/s", inStock: false, ean: "3348-9012-50146" }, { name: "No price" }] },
    "https://shop.hr/search"
  );
  assert.equal(offers.length, 1);
  assert.equal(offers[0].title, "Dior Sauvage EDT 100 ml");
  assert.equal(offers[0].available, false);
  assert.equal(offers[0].barcode, "3348901250146");
  assert.equal(offers[0].url, "https://shop.hr/s");
});

test("zivada.hr titles: Croatian concentrations, „Eau Sauvage“ is not „Sauvage“, a deo stick is not a perfume", () => {
  const offer = (title: string, ml: number | null = 100) => ({
    variantId: title, handle: "", title, vendor: "Dior", barcode: null, ml, tester: false, price: 1, available: true,
  });
  const edt = ours({ title: "Sauvage EDT", variantTitle: "100 ml", vendor: "Dior" });
  assert.equal(match(edt, offer("Dior Sauvage toaletna voda za muškarce 100 ml")), "same");
  assert.equal(match(edt, offer("Dior Sauvage parfemska voda za muškarce 100 ml")), null); // EDP
  assert.equal(match(edt, offer("Dior Sauvage parfem za muškarce 100 ml")), null); // parfum
  assert.equal(match(edt, offer("Dior Eau Sauvage toaletna voda za muškarce 100 ml")), null); // another perfume
  assert.equal(match(edt, offer("Dior Sauvage deostik za muškarce 75 ml", 75)), null); // not a perfume
  assert.equal(match(edt, offer("Dior Sauvage Elixir parfémový extrakt pro muže 60 ml", 60)), null);
  const eau = ours({ title: "Eau Sauvage Eau de Toilette", variantTitle: "100 ml", vendor: "Christian Dior" });
  assert.equal(match(eau, offer("Dior Eau Sauvage toaletna voda za muškarce 100 ml")), "same");
});

test("a ProductGroup with its sizes as variants (zivada.hr)", () => {
  const html = ld({
    "@type": "ProductGroup",
    name: "Dior Sauvage toaletna voda za muškarce",
    brand: { "@type": "Brand", name: "Dior" },
    hasVariant: [
      { "@type": "Product", name: "Dior Sauvage toaletna voda za muškarce 60 ml", gtin13: "3348901250153", url: "https://www.zivada.hr/dior-sauvage-p140484/?vid=120859", offers: { "@type": "Offer", price: 83.46, priceCurrency: "EUR", availability: "https://schema.org/InStock" } },
      { "@type": "Product", name: "Dior Sauvage toaletna voda za muškarce 100 ml", gtin13: "3348901250146", url: "https://www.zivada.hr/dior-sauvage-p140484/?vid=138289", offers: { "@type": "Offer", price: 118.5, priceCurrency: "EUR", availability: "https://schema.org/InStock" } },
    ],
  });
  const offers = offersFromJsonLd(html, "https://www.zivada.hr/dior-sauvage-p140484/");
  assert.deepEqual(offers.map((o) => [o.vendor, o.ml, o.price, o.barcode]), [
    ["Dior", 60, 83.46, "3348901250153"],
    ["Dior", 100, 118.5, "3348901250146"],
  ]);
  const byName = ours({ title: "Sauvage EDT", variantTitle: "100 ml", vendor: "Dior" });
  assert.deepEqual(offers.map((o) => match(byName, o)), ["other_size", "same"]);
  const byEan = ours({ title: "Something else entirely", vendor: "X", barcode: "3348901250146" });
  assert.equal(match(byEan, offers[1]), "ean");
});
