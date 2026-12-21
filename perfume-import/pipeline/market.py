"""Competitors' prices (decisions #54): read a Shopify shop's public catalog and tell which of its offers are the
same product as ours.

Only public storefront data is read (products.json, a product's .js, the predictive search), and only when a
person asks. The whole catalog has no barcodes, so there a product is matched by brand, name, volume and tester;
a product read on its own page (a one-product check) has its barcode too, and the EAN is the surest match.
Nothing here guesses: an offer whose name has words ours does not (a gift set, „for Her“) is another product."""

import re
import statistics
import time
import unicodedata
from dataclasses import dataclass, field

import httpx

TIMEOUT = 20
PAGE = 250
MAX_PAGES = 60  # 15 000 products: far more than a perfume shop has
USER_AGENT = "Mozilla/5.0 (compatible; price-check)"

ML = re.compile(r"(\d+(?:[.,]\d+)?)\s*ml\b", re.IGNORECASE)
SIZE_WORD = re.compile(r"\d+(ml)?")  # „100“, „100ml“ after punctuation is gone
TESTER = re.compile(r"\b(tester|тестер)\b", re.IGNORECASE)
CONCENTRATION = [
    (re.compile(r"\bextrait\b", re.I), "EXTRAIT"),
    (re.compile(r"\belixir\b", re.I), "ELIXIR"),
    (re.compile(r"\beau de parfum\b|\bedp\b", re.I), "EDP"),
    (re.compile(r"\beau de toilette\b|\bedt\b", re.I), "EDT"),
    (re.compile(r"\beau de cologne\b|\bedc\b|\bcologne\b", re.I), "EDC"),  # „Aventus Cologne“ is not Aventus
    (re.compile(r"\bparfum\b|\bpure perfume\b", re.I), "PARFUM"),
]
# Words that say nothing about which perfume it is: concentrations, sizes, the decant words of our markets and
# the usual marketing words. A word not here that one side has and the other not makes it another product.
GENERIC = set(
    """eau de du la le l parfum perfume parfem parfém parfema parfemska voda toilette cologne edp edt edc extrait
    spray vapo vaporisateur natural ml tester decant decants dekant dekanti odstrik odstrek odstrekk uzorak vzorek
    vzorky sample samples atomizer atomiser travel refillable refill fragrance fragrances for pour men man mens
    women woman womens unisex new original authentic size sizes bottle the and""".split()
)


class MarketError(Exception):
    """Bulgarian message."""


def plain(text: str | None) -> str:
    """Lower case, accents off, punctuation as spaces: „L'Homme Idéal“ -> „l homme ideal“."""
    text = unicodedata.normalize("NFKD", str(text or "")).encode("ascii", "ignore").decode()
    return " ".join(re.sub(r"[^a-z0-9]+", " ", text.casefold()).split())


def _latin_words(text: str | None) -> list[str]:
    """The words of a title, Latin script only (a Greek „για άνδρες“ is description, not the product's name)."""
    kept = " ".join(w for w in str(text or "").split() if not re.search(r"[\u0370-\u03ff\u0400-\u04ff]", w))
    return plain(kept).split()


def concentration(text: str | None) -> str | None:
    for pattern, code in CONCENTRATION:
        if pattern.search(str(text or "")):
            return code
    return None


def ml_of(text: str | None) -> float | None:
    m = ML.search(str(text or ""))
    return float(m.group(1).replace(",", ".")) if m else None


@dataclass
class Ours:
    """One of our store copies, as much as matching needs."""

    brand: str
    title: str
    ml: float | None
    tester: bool
    ean: str = ""
    words: frozenset = field(default_factory=frozenset)
    concentration: str | None = None


def ours(title: str, vendor: str | None, ml: float | None = None, ean: str | None = None) -> Ours:
    brand = plain(vendor)
    words = _name_words(title, vendor)
    return Ours(
        brand=brand,
        title=title,
        ml=ml if ml else ml_of(title),
        tester=bool(TESTER.search(title or "")),
        ean=str(ean or "").strip(),
        words=words,
        concentration=concentration(title),
    )


def _name_words(title: str, vendor: str | None, more_brands: str | None = None) -> frozenset:
    skip = set(plain(vendor).split()) | set(plain(more_brands).split())
    return frozenset(
        w
        for w in _latin_words(title)
        if len(w) > 1 and w not in GENERIC and w not in skip and not SIZE_WORD.fullmatch(w)
    )


@dataclass
class Offer:
    variant_id: str
    handle: str
    title: str
    vendor: str
    barcode: str | None
    ml: float | None
    tester: bool
    price: float
    available: bool


def offers_of(product: dict) -> list[Offer]:
    """A Shopify product (from products.json or a product's .js) as one offer per variant with a price."""
    out = []
    title = str(product.get("title") or "")
    tags = product.get("tags") or []
    tags = tags if isinstance(tags, list) else str(tags).split(",")
    product_tester = bool(TESTER.search(title) or any(TESTER.search(str(t)) for t in tags))
    for v in product.get("variants") or []:
        price = v.get("price")
        try:  # products.json gives "60.90", a product's .js gives cents (6090)
            amount = float(price) / 100 if isinstance(price, int) and not isinstance(price, bool) else float(price)
        except (TypeError, ValueError):
            continue
        name = str(v.get("title") or "")
        full = title if name in ("", "Default Title") else f"{title} · {name}"
        out.append(
            Offer(
                variant_id=str(v.get("id")),
                handle=str(product.get("handle") or ""),
                title=full,
                vendor=str(product.get("vendor") or ""),
                barcode=(str(v.get("barcode")).strip() or None) if v.get("barcode") else None,
                ml=ml_of(name) or ml_of(title),
                tester=product_tester or bool(TESTER.search(name)),
                price=amount,
                available=bool(v.get("available", True)),
            )
        )
    return out


def match(our: Ours, offer: Offer) -> str | None:
    """How an offer is the same product as ours: „EAN“, „име и обем“, „име, друг обем“; None when it is not."""
    if our.ean and offer.barcode and our.ean.lstrip("0") == offer.barcode.lstrip("0"):
        return "EAN"
    if our.tester != offer.tester:
        return None
    if our.brand and not brand_in(our.brand, f"{offer.vendor} {offer.title}"):
        return None
    theirs = concentration(offer.title)
    if our.concentration and theirs and our.concentration != theirs:
        return None
    words = _name_words(offer.title, offer.vendor, our.brand)
    if not our.words or words != our.words:
        return None
    if our.ml and offer.ml and abs(our.ml - offer.ml) < 0.5:
        return "име и обем"
    return "име, друг обем" if offer.ml else None


def brand_words(brand: str) -> list[str]:
    """The words that name a brand: „Christian Dior“ -> christian, dior (each one is enough to find it)."""
    return [w for w in plain(brand).split() if len(w) >= 3 and w not in GENERIC]


def brand_in(brand: str, text: str) -> bool:
    """The brand is in the text: whole, or by a word of it („Dior“ in „Christian Dior Sauvage“ and the other way
    round)."""
    words = set(plain(text).split())
    return plain(brand) in plain(text) or any(w in words for w in brand_words(brand) if len(w) >= 4)


def _small(ml: float) -> bool:
    return ml <= 25  # decants and minis are compared among themselves, not with full bottles


def market_price(our_ml: float | None, offers: list[tuple[Offer, str, float]]) -> tuple[float | None, str | None]:
    """The market's price for our size, in euros, from (offer, how, price in euros): the cheapest available offer
    of the same size; else our size times the median € per ml of the same kind (decant or full bottle)."""
    same = [eur for o, how, eur in offers if how in ("EAN", "име и обем") and o.available]
    if same:
        return min(same), "same"
    if not our_ml:
        return None, None
    per_ml = [eur / o.ml for o, _, eur in offers if o.available and o.ml and _small(o.ml) == _small(our_ml)]
    if not per_ml:
        return None, None
    return statistics.median(per_ml) * our_ml, "per_ml"


# ---- reading a shop ------------------------------------------------------------------------------------


def domain_of(text: str) -> str:
    """„https://www.Shop.hr/collections/x“ -> „www.shop.hr“."""
    host = re.sub(r"^[a-z]+://", "", str(text or "").strip().lower()).split("/")[0].split("?")[0]
    if not re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?", host):
        raise MarketError("Въведи адреса на магазина, напр. dekant.hr.")
    return host


def _client(http: httpx.Client | None) -> httpx.Client:
    return http or httpx.Client(timeout=TIMEOUT, follow_redirects=True, headers={"User-Agent": USER_AGENT})


def _get(http: httpx.Client, url: str, params: dict | None = None) -> httpx.Response:
    try:
        return http.get(url, params=params)
    except httpx.HTTPError as exc:
        raise MarketError(f"{url.split('/')[2]} не отговаря ({type(exc).__name__}).") from exc


def shop_info(domain: str, http: httpx.Client | None = None) -> dict:
    """The shop's currency and name; a shop that is not on Shopify (or hides its catalog) says so."""
    http = _client(http)
    response = _get(http, f"https://{domain}/meta.json")
    try:
        data = response.json() if response.status_code == 200 else None
    except ValueError:
        data = None
    if not isinstance(data, dict) or not data.get("currency"):
        raise MarketError(
            f"{domain} не е магазин на Shopify или не показва каталога си. Сайтове извън Shopify идват в стъпка 2."
        )
    return {"currency": data["currency"], "name": data.get("name") or domain}


def read_catalog(domain: str, http: httpx.Client | None = None, pause: float = 0.5, sleep=time.sleep) -> list[Offer]:
    """Every offer of the shop, page by page (products.json, 250 a page)."""
    http = _client(http)
    out: list[Offer] = []
    for page in range(1, MAX_PAGES + 1):
        response = _get(http, f"https://{domain}/products.json?limit={PAGE}&page={page}")
        if response.status_code == 429:  # the shop asks to slow down: once more after a pause
            sleep(5)
            response = _get(http, f"https://{domain}/products.json?limit={PAGE}&page={page}")
        if response.status_code != 200:
            raise MarketError(f"{domain} отговори с HTTP {response.status_code} на страница {page} от каталога.")
        products = (response.json() or {}).get("products") or []
        for product in products:
            out.extend(offers_of(product))
        if len(products) < PAGE:
            return out
        sleep(pause)
    return out


def search(domain: str, query: str, http: httpx.Client | None = None, limit: int = 6) -> list[Offer]:
    """The shop's own search for one product, each hit read on its page (with its barcode)."""
    http = _client(http)
    response = _get(
        http,
        f"https://{domain}/search/suggest.json",
        {"q": query, "resources[type]": "product", "resources[limit]": limit},
    )
    if response.status_code != 200:
        raise MarketError(f"Търсенето в {domain} отговори с HTTP {response.status_code}.")
    hits = ((response.json() or {}).get("resources") or {}).get("results", {}).get("products") or []
    out: list[Offer] = []
    for hit in hits[:limit]:
        handle = hit.get("handle")
        if not handle:
            continue
        page = _get(http, f"https://{domain}/products/{handle}.js")
        if page.status_code == 200:
            out.extend(offers_of(page.json()))
    return out
