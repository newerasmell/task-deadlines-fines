import { test } from "node:test";
import assert from "node:assert/strict";
import {
  domainOf,
  MarketError,
  match,
  offersOf,
  ours,
  perMlPrice,
  searchQuery,
  type Offer,
  type ShopifyProduct,
} from "./marketMatch";

function offers(title: string, vendor: string, variants: ShopifyProduct["variants"], tags: string[] = []): Offer[] {
  return offersOf({ title, handle: "h", vendor, tags, variants });
}

test("the same perfume is found by name, volume and tester (titles as the trial shops wrote them)", () => {
  const aventus = ours({ title: "Creed Aventus EDP 15 ml", vendor: "Creed" });
  const dekant = offers("Aventus", "Creed", [
    { id: 1, title: "15 ml", price: "60.90" },
    { id: 2, title: "10 ml", price: "42.90" },
  ]);
  assert.deepEqual(
    dekant.map((o) => match(aventus, o)),
    ["same", "other_size"]
  );

  const sample = offers("Aventus Creed Men's Decant Fragrance Samples", "Creed", [{ id: 3, title: "20 ml", price: "60.85" }]);
  assert.equal(match(aventus, sample[0]), "other_size");

  const others: [string, Offer][] = [
    ["for Her: another perfume", offers("Creed Aventus for Her", "Creed", [{ id: 4, title: "Default Title", price: "80" }])[0]],
    ["a gift set", offers("Aventus Gift Set", "Creed", [{ id: 5, title: "Default Title", price: "90" }])[0]],
    ["a tester", offers("Aventus 15 ml TESTER", "Creed", [{ id: 6, title: "Default Title", price: "40" }])[0]],
    ["Aventus Cologne is another one", offers("Aventus Cologne", "Creed", [{ id: 10, title: "15 ml", price: "40" }])[0]],
  ];
  for (const [why, offer] of others) assert.equal(match(aventus, offer), null, why);
});

test("Greek words are description; Dior and Christian Dior are the same brand; another concentration is not", () => {
  const sauvage = ours({ title: "Dior Sauvage EDT 100 ml", vendor: "Dior" });
  const greek = offers("Christian Dior Sauvage Eau de Toilette Για άνδρες 100 ml", "Christian Dior", [
    { id: 7, title: "Default Title", price: "146.99" },
  ]);
  assert.equal(match(sauvage, greek[0]), "same");

  const parfum = offers("Dior Sauvage Parfum 100ml", "Dior", [{ id: 8, title: "Default Title", price: "120" }]);
  assert.equal(match(sauvage, parfum[0]), null);
});

test("a Cyrillic „тестер“ counts as a tester", () => {
  const ourTester = ours({ title: "Creed Aventus EDP 100 ml тестер", vendor: "Creed" });
  assert.equal(ourTester.tester, true);
  const bottle = offers("Aventus", "Creed", [{ id: 1, title: "100 ml", price: "300" }]);
  assert.equal(match(ourTester, bottle[0]), null);
  const tester = offers("Aventus тестер", "Creed", [{ id: 2, title: "100 ml", price: "250" }]);
  assert.equal(tester[0].tester, true);
  assert.equal(match(ourTester, tester[0]), "same");
});

test("the EAN is the surest match, and a product's .js gives cents", () => {
  const our = ours({ title: "Dior Sauvage EDT 100 ml", vendor: "Dior", barcode: "3348901250146" });
  const page = offersOf({
    title: "Sauvage Refillable",
    vendor: "Parfums Christian Dior",
    variants: [{ id: 9, title: "Default Title", price: 14699, barcode: "3348901250146" }],
  });
  assert.equal(page[0].price, 146.99);
  assert.equal(match(our, page[0]), "ean");
  // leading zeros don't matter
  const zero = offersOf({ title: "x", vendor: "y", variants: [{ id: 1, price: "1", barcode: "03348901250146" }] });
  assert.equal(match(our, zero[0]), "ean");
});

test("both sides without any ml count as the same size; one side without ml is no match", () => {
  const cap = ours({ title: "Wool Beanie", variantTitle: "Black", vendor: "Acme" });
  const theirs = offers("Wool Beanie", "Acme", [{ id: 1, title: "Black", price: "20" }]);
  assert.equal(match(cap, theirs[0]), "same");
  const red = offers("Wool Beanie", "Acme", [{ id: 2, title: "Red", price: "20" }]);
  assert.equal(match(cap, red[0]), null);

  const perfume = ours({ title: "Creed Aventus EDP 100 ml", vendor: "Creed" });
  const noSize = offers("Aventus", "Creed", [{ id: 3, title: "Default Title", price: "100" }]);
  assert.equal(match(perfume, noSize[0]), null);
});

test("the variant title gives our size", () => {
  const our = ours({ title: "Creed Aventus EDP", variantTitle: "50 ml", vendor: "Creed" });
  assert.equal(our.ml, 50);
  const theirs = offers("Aventus", "Creed", [{ id: 1, title: "50 ml", price: "200" }]);
  assert.equal(match(our, theirs[0]), "same");
});

test("the market price for our size by price per ml", () => {
  const same = { ml: 15, price: 60.9, available: true };
  const gone = { ml: 15, price: 30, available: false };
  const small = { ml: 10, price: 42.9, available: true };
  const bottle = { ml: 100, price: 250, available: true };

  // out of stock ignored
  assert.deepEqual(perMlPrice(15, [same, gone]), { price: 60.9, count: 1 });
  // a full bottle's € per ml is not a decant's
  const r = perMlPrice(15, [small, bottle]);
  assert.ok(r);
  assert.equal(r.count, 1);
  assert.ok(Math.abs(r.price - (42.9 / 10) * 15) < 0.01);
  // a full bottle of ours compares with full bottles only
  assert.deepEqual(perMlPrice(50, [small, bottle]), { price: 125, count: 1 });
  // median of two
  assert.deepEqual(perMlPrice(100, [bottle, { ml: 50, price: 150, available: true }]), { price: 275, count: 2 });
  assert.equal(perMlPrice(null, [bottle]), null);
  assert.equal(perMlPrice(15, [bottle]), null);
});

test("a shop's address", () => {
  assert.equal(domainOf("https://www.Dekant.hr/collections/creed?x=1"), "www.dekant.hr");
  assert.equal(domainOf("dekant.hr"), "dekant.hr");
  assert.throws(() => domainOf("not a shop"), MarketError);
});

test("the search query is the brand and the name words", () => {
  assert.equal(searchQuery(ours({ title: "Creed Aventus EDP 15 ml", vendor: "Creed" })), "creed aventus");
  assert.equal(
    searchQuery(ours({ title: "Dior Sauvage Eau de Toilette 100 ml", vendor: "Christian Dior" })),
    "christian dior sauvage"
  );
});
