"""„Пазарът“ (decisions #54): which competitor offers are our product, the market price for our size, reading a
Shopify shop's public catalog, and the checks of all products and of one."""

import json
import threading

import httpx
import pytest
from sqlalchemy import delete
from sqlalchemy.orm import Session

from pipeline import market as m
from tests.test_catalog import audits  # noqa: F401  (the fixture)


def _offers(title, vendor, variants, tags=None):
    return m.offers_of({"title": title, "handle": "h", "vendor": vendor, "tags": tags or [], "variants": variants})


def test_the_same_perfume_is_found_by_name_volume_and_tester():
    """Titles as the shops in the trial wrote them (dekant.hr, decantsample.com, luxxcosmetic.gr)."""
    aventus = m.ours("Creed Aventus EDP 15 ml", "Creed", 15)
    dekant = _offers(
        "Aventus",
        "Creed",
        [{"id": 1, "title": "15 ml", "price": "60.90"}, {"id": 2, "title": "10 ml", "price": "42.90"}],
    )
    assert [m.match(aventus, o) for o in dekant] == ["име и обем", "име, друг обем"]
    sample = _offers(
        "Aventus Creed Men's Decant Fragrance Samples", "Creed", [{"id": 3, "title": "20 ml", "price": "60.85"}]
    )
    assert m.match(aventus, sample[0]) == "име, друг обем"
    for other in (
        _offers(
            "Creed Aventus for Her", "Creed", [{"id": 4, "title": "Default Title", "price": "80"}]
        ),  # another perfume
        _offers("Aventus Gift Set", "Creed", [{"id": 5, "title": "Default Title", "price": "90"}]),  # a set
        _offers("Aventus 15 ml TESTER", "Creed", [{"id": 6, "title": "Default Title", "price": "40"}]),  # a tester
        _offers("Aventus Cologne", "Creed", [{"id": 10, "title": "15 ml", "price": "40"}]),  # dekant.hr: another one
    ):
        assert m.match(aventus, other[0]) is None

    sauvage = m.ours("Dior Sauvage EDT 100 ml", "Dior", 100)
    greek = _offers(
        "Christian Dior Sauvage Eau de Toilette Για άνδρες 100 ml",
        "Christian Dior",
        [{"id": 7, "title": "Default Title", "price": "146.99"}],
    )
    assert m.match(sauvage, greek[0]) == "име и обем"  # the Greek words are description, the brand is Dior both ways
    parfum = _offers("Dior Sauvage Parfum 100ml", "Dior", [{"id": 8, "title": "Default Title", "price": "120"}])
    assert m.match(sauvage, parfum[0]) is None  # another concentration


def test_the_ean_is_the_surest_match():
    ours = m.ours("Dior Sauvage EDT 100 ml", "Dior", 100, "3348901250146")
    page = m.offers_of(
        {
            "title": "Sauvage Refillable",
            "vendor": "Parfums Christian Dior",
            "variants": [{"id": 9, "title": "Default Title", "price": 14699, "barcode": "3348901250146"}],
        }
    )
    assert page[0].price == 146.99  # a product's .js gives cents
    assert m.match(ours, page[0]) == "EAN"


def test_the_market_price_for_our_size():
    our = 15.0
    same = m.Offer("1", "h", "x · 15 ml", "C", None, 15, False, 60.9, True)
    gone = m.Offer("2", "h", "x · 15 ml", "C", None, 15, False, 30.0, False)
    small = m.Offer("3", "h", "x · 10 ml", "C", None, 10, False, 42.9, True)
    bottle = m.Offer("4", "h", "x · 100 ml", "C", None, 100, False, 250.0, True)
    assert m.market_price(our, [(same, "име и обем", 60.9), (gone, "име и обем", 30.0)]) == (60.9, "same")
    price, kind = m.market_price(our, [(small, "име, друг обем", 42.9), (bottle, "име, друг обем", 250.0)])
    assert kind == "per_ml" and price == pytest.approx(42.9 / 10 * 15)  # a full bottle's € per ml is not a decant's


def test_a_shop_address_and_a_shop_that_is_not_on_shopify():
    assert m.domain_of("https://www.Dekant.hr/collections/creed?x=1") == "www.dekant.hr"
    with pytest.raises(m.MarketError):
        m.domain_of("not a shop")
    http = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(404, text="<html>")))
    with pytest.raises(m.MarketError, match="не е магазин на Shopify"):
        m.shop_info("example.hr", http)


class FakeShop:
    """A competitor's public storefront: meta.json, products.json in pages, the search and product pages."""

    def __init__(self, products, currency="EUR"):
        self.products, self.currency, self.calls = products, currency, []

    def client(self) -> httpx.Client:
        return httpx.Client(transport=httpx.MockTransport(self.handle))

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.calls.append(str(request.url))
        path = request.url.path
        if path == "/meta.json":
            return httpx.Response(200, json={"name": "Rival", "currency": self.currency})
        if path == "/products.json":
            page, size = int(request.url.params["page"]), int(request.url.params["limit"])
            part = self.products[(page - 1) * size : page * size]
            return httpx.Response(
                200,
                json={
                    "products": [
                        {**p, "variants": [{k: v for k, v in x.items() if k != "barcode"} for x in p["variants"]]}
                        for p in part
                    ]
                },
            )
        if path == "/search/suggest.json":
            words = request.url.params["q"].casefold().split()
            hits = [
                {"handle": p["handle"]} for p in self.products if all(w in json.dumps(p).casefold() for w in words[1:])
            ]
            return httpx.Response(200, json={"resources": {"results": {"products": hits}}})
        if path.startswith("/products/") and path.endswith(".js"):
            handle = path.removeprefix("/products/").removesuffix(".js")
            p = next(p for p in self.products if p["handle"] == handle)
            return httpx.Response(
                200, json={**p, "variants": [{**v, "price": round(float(v["price"]) * 100)} for v in p["variants"]]}
            )
        return httpx.Response(404)


@pytest.mark.db
def test_checking_the_market_of_all_products_and_of_one(audits, fixed_rates, monkeypatch):  # noqa: F811
    from db import market, newbatch, review
    from db.models import Competitor

    monkeypatch.setattr(newbatch, "_jobs", {})
    (_, hr), (shared, _) = audits
    copy = next(p for p in review.get_batch(hr)["products"] if p["ean"] == shared)
    fields = copy["stores"]["parfemija"]["fields"]
    title, vendor = fields["title"]["value"], fields["vendor"]["value"]
    ml = m.ml_of(title) or 100
    price = float(str(fields["price"]["value"]).replace(",", "."))
    name = title.replace(vendor, "").strip()
    rival = FakeShop(
        [
            {
                "title": name,
                "handle": "same",
                "vendor": vendor,
                "tags": [],
                "variants": [
                    {
                        "id": 11,
                        "title": f"{ml:g} ml",
                        "price": f"{price * 1.25:.2f}",
                        "available": True,
                        "barcode": shared,
                    },
                ],
            },
            {
                "title": f"{name} Gift Set",
                "handle": "set",
                "vendor": vendor,
                "tags": [],
                "variants": [
                    {"id": 12, "title": "Default Title", "price": "10.00", "available": True},
                ],
            },
            *[
                {
                    "title": f"Other {i}",
                    "handle": f"o{i}",
                    "vendor": "X",
                    "tags": [],
                    "variants": [{"id": 100 + i, "title": "Default Title", "price": "1"}],
                }
                for i in range(300)
            ],
        ]
    )
    with pytest.raises(market.MarketCheckError, match="държава"):
        market.add("rival.hr", "XX", http=rival.client())
    added = market.add("https://rival.hr/", "HR", http=rival.client())
    try:
        assert added["domain"] == "rival.hr" and added["currency"] == "EUR" and added["label"] == "Rival"
        job_id = market.start_check_all("Мария", http=rival.client())
        next(t for t in threading.enumerate() if t.name == f"market-{job_id}").join(timeout=60)
        job = newbatch.job(job_id)
        assert job["error"] is None and "Пазарът е проверен" in job["result"]["message"], job
        assert sum("products.json" in c for c in rival.calls) == 2  # 302 products: two pages of 250
        hr_market = next(b for b in market.market(copy["id"])["markets"] if b["country"] == "HR")
        assert [o["how"] for o in hr_market["offers"]] == ["име и обем"]  # the gift set is another product
        ours = next(o for o in hr_market["ours"] if o["store"] == "parfemija")
        assert ours["diff"] == pytest.approx(-0.2, abs=0.01) and ours["by"] == "same"  # 20% under the market
        assert market.summaries({copy["id"]})[copy["id"]]["diff"] == pytest.approx(-0.2, abs=0.01)

        one = market.check_product(copy["id"], http=rival.client())  # its page has the barcode: the EAN matches
        hr_market = next(b for b in one["markets"] if b["country"] == "HR")
        assert hr_market["offers"][0]["how"] == "EAN" and not one["errors"]
    finally:
        from db.repo import engine

        with Session(engine()) as session, session.begin():
            session.execute(delete(Competitor).where(Competitor.domain == "rival.hr"))
