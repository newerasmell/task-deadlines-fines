"""„Пазарът“: competitors' prices beside ours (decisions #54).

A competitor is a Shopify shop in one market (a country of our stores). Nothing runs on its own: „Провери
всички“ reads every competitor's whole catalog and checks every product of ours in its market, a background job;
„Провери пазара“ on one product asks each competitor of its markets for that product only (its search, then each
hit's page, which has the barcode) and checks just that product. A check keeps, per store copy of ours, the
matched offers and the market price (the cheapest same size, else the € per ml of the same kind) against ours."""

import threading
import time
import uuid
from datetime import UTC, datetime

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from db import catalog, newbatch
from db.models import Competitor, CompetitorOffer, FieldRow, MarketCheck, StoreProduct
from pipeline import fx
from pipeline import market as m

KEYS = ("title", "vendor", "price", "product_milliliters", "ean")
CHUNK = 2000


class MarketCheckError(Exception):
    """Bulgarian message."""


def _engine():
    from db.repo import engine

    return engine()


def _stores() -> dict[str, dict]:
    from db.stores import list_stores

    return {s["key"]: s for s in list_stores()}


def _json(c: Competitor) -> dict:
    return {
        "id": c.id,
        "domain": c.domain,
        "country": c.country,
        "label": c.label or c.domain,
        "kind": c.kind,
        "currency": c.currency,
        "read_at": c.read_at.isoformat() if c.read_at else None,
        "products": c.products,
        "error": c.error,
    }


# ---- competitors ---------------------------------------------------------------------------------------


def list_competitors() -> list[dict]:
    with Session(_engine()) as session:
        rows = session.execute(select(Competitor).order_by(Competitor.country, Competitor.domain)).scalars()
        return [_json(c) for c in rows]


def countries() -> list[str]:
    """The markets we sell in: the countries of our stores."""
    return sorted({s["country"] for s in _stores().values() if s.get("country")})


def add(domain: str, country: str, label: str | None = None, http=None) -> dict:
    domain = m.domain_of(domain)
    country = (country or "").strip().upper()
    if country not in countries():
        raise MarketCheckError("Избери държава, в която имаш магазин.")
    try:
        info = m.shop_info(domain, http)
    except m.MarketError as exc:
        raise MarketCheckError(str(exc)) from exc
    with Session(_engine()) as session, session.begin():
        found = session.execute(
            select(Competitor).where(Competitor.domain == domain, Competitor.country == country)
        ).scalar_one_or_none()
        if found is not None:
            raise MarketCheckError(f"{domain} вече е конкурент за {country}.")
        row = Competitor(
            domain=domain, country=country, label=(label or "").strip() or info["name"], currency=info["currency"]
        )
        session.add(row)
        session.flush()
        return _json(row)


def remove(competitor_id: int) -> None:
    with Session(_engine()) as session, session.begin():
        row = session.get(Competitor, competitor_id)
        if row is None:
            raise KeyError(f"Няма конкурент {competitor_id}.")
        session.delete(row)


def _save_offers(session: Session, competitor_id: int, offers: list[m.Offer], whole: bool) -> None:
    """The offers as read now. A whole catalog replaces the competitor's offers; a search adds or updates the
    ones it found and leaves the rest."""
    if whole:
        session.execute(delete(CompetitorOffer).where(CompetitorOffer.competitor_id == competitor_id))
        known: dict[str, CompetitorOffer] = {}
    else:
        ids = [o.variant_id for o in offers]
        known = {
            r.variant_id: r
            for r in session.execute(
                select(CompetitorOffer).where(
                    CompetitorOffer.competitor_id == competitor_id, CompetitorOffer.variant_id.in_(ids)
                )
            ).scalars()
        }
    now = datetime.now(UTC)
    seen: set[str] = set()
    for o in offers:
        if o.variant_id in seen:
            continue
        seen.add(o.variant_id)
        row = known.get(o.variant_id) or CompetitorOffer(competitor_id=competitor_id, variant_id=o.variant_id)
        row.handle, row.title, row.vendor = o.handle, o.title[:2000], o.vendor or None
        row.barcode = (o.barcode or None) and o.barcode[:14]
        row.barcode = row.barcode or (known[o.variant_id].barcode if o.variant_id in known else None)
        row.ml, row.tester, row.price, row.available, row.read_at = o.ml, o.tester, o.price, o.available, now
        session.add(row)


def read_competitor(competitor_id: int, http=None, sleep=time.sleep) -> int:
    """Read one competitor's whole catalog. Returns how many products it has."""
    with Session(_engine()) as session:
        row = session.get(Competitor, competitor_id)
        if row is None:
            raise KeyError(f"Няма конкурент {competitor_id}.")
        domain = row.domain
    try:
        offers = m.read_catalog(domain, http, sleep=sleep)
        error = None
    except m.MarketError as exc:
        offers, error = None, str(exc)
    with Session(_engine()) as session, session.begin():
        row = session.get(Competitor, competitor_id)
        row.error = error
        if offers is not None:
            _save_offers(session, competitor_id, offers, whole=True)
            row.read_at = datetime.now(UTC)
            row.products = len({o.handle for o in offers})
    if error:
        raise MarketCheckError(error)
    return len({o.handle for o in offers})


# ---- our copies ----------------------------------------------------------------------------------------


def _copies(product_ids: list[int] | None = None) -> list[dict]:
    """Our store copies to check (every product of the list, or these products), with what matching needs."""
    stores = _stores()
    pairs: list[tuple[int, str]] = []
    for e in catalog._entries()[0]:  # as it is now: a product added a moment ago is checked too
        for store, at in e["stores"].items():
            if product_ids is None or at["product_id"] in product_ids:
                pairs.append((at["product_id"], store))
    out = []
    with Session(_engine()) as session:
        for start in range(0, len(pairs), CHUNK):
            part = pairs[start : start + CHUNK]
            sps = {
                (sp.product_id, sp.store_key): sp.id
                for sp in session.execute(
                    select(StoreProduct.id, StoreProduct.product_id, StoreProduct.store_key).where(
                        StoreProduct.product_id.in_([p for p, _ in part])
                    )
                )
            }
            ids = [sps[p] for p in part if p in sps]
            values: dict[int, dict] = {}
            for sp_id, key, value in session.execute(
                select(FieldRow.store_product_id, FieldRow.key, FieldRow.value).where(
                    FieldRow.store_product_id.in_(ids), FieldRow.key.in_(KEYS)
                )
            ):
                values.setdefault(sp_id, {})[key] = value
            for product_id, store in part:
                sp_id = sps.get((product_id, store))
                if sp_id is None:
                    continue
                v = values.get(sp_id, {})
                info = stores.get(store) or {}
                out.append(
                    {
                        "sp_id": sp_id,
                        "product_id": product_id,
                        "store": store,
                        "label": str(info.get("label") or store).split(" (")[0],
                        "country": info.get("country"),
                        "currency": info.get("currency"),
                        "price": _number(v.get("price")),
                        "ours": m.ours(
                            str(v.get("title") or ""), str(v.get("vendor") or ""), m.ml_of(v.get("product_milliliters"))
                        ),
                        "ean": str(v.get("ean") or ""),
                    }
                )
    for c in out:
        c["ours"].ean = c.pop("ean")
    return out


def _number(value) -> float | None:
    try:
        return float(str(value).replace(",", ".")) if value not in (None, "") else None
    except ValueError:
        return None


# ---- checking --------------------------------------------------------------------------------------------


def _offers_by_country(countries_: set[str]) -> dict[str, list[tuple[CompetitorOffer, str]]]:
    """(offer, competitor currency) per market, for these countries."""
    out: dict[str, list] = {}
    with Session(_engine()) as session:
        rows = session.execute(
            select(CompetitorOffer, Competitor.country, Competitor.currency)
            .join(Competitor, Competitor.id == CompetitorOffer.competitor_id)
            .where(Competitor.country.in_(countries_))
        ).all()
        for offer, country, currency in rows:
            session.expunge(offer)
            out.setdefault(country, []).append((offer, currency or "EUR"))
    return out


def _as_offer(r: CompetitorOffer) -> m.Offer:
    return m.Offer(r.variant_id, r.handle, r.title, r.vendor or "", r.barcode, r.ml, r.tester, r.price, r.available)


def _check(copies: list[dict]) -> int:
    """Match and save the market check of these copies. Returns how many have a comparison."""
    _, table = fx.rates()
    markets = _offers_by_country({c["country"] for c in copies if c["country"]})
    # Offers by each word of their brand and title, and by barcode: a copy is compared only with the offers that
    # name its brand (or have its EAN), not with every offer of the market.
    by_word: dict[str, dict[str, list]] = {}
    by_code: dict[str, dict[str, list]] = {}
    for country, rows in markets.items():
        words, codes = by_word.setdefault(country, {}), by_code.setdefault(country, {})
        for pair in rows:
            row = pair[0]
            for w in set(m.plain(f"{row.vendor} {row.title}").split()):
                words.setdefault(w, []).append(pair)
            if row.barcode:
                codes.setdefault(row.barcode.lstrip("0"), []).append(pair)
    compared = 0
    now = datetime.now(UTC)
    with Session(_engine()) as session, session.begin():
        for c in copies:
            our = c["ours"]
            words = by_word.get(c["country"], {})
            candidates = [pair for w in m.brand_words(our.brand) for pair in words.get(w, [])]
            if our.ean:
                candidates += by_code.get(c["country"], {}).get(our.ean.lstrip("0"), [])
            found, seen = [], set()
            for row, currency in candidates:
                if row.id in seen:
                    continue
                seen.add(row.id)
                how = m.match(our, _as_offer(row))
                eur = fx.to_eur(row.price, currency, table) if how else None
                if how and eur:
                    found.append((row, how, eur))
            ours_eur = fx.to_eur(c["price"], c["currency"] or "EUR", table) if c["price"] else None
            market, kind = m.market_price(our.ml, [(_as_offer(r), how, eur) for r, how, eur in found])
            diff = (ours_eur - market) / market if ours_eur and market else None
            compared += diff is not None
            check = session.get(MarketCheck, c["sp_id"]) or MarketCheck(store_product_id=c["sp_id"])
            check.checked_at, check.ours_eur, check.market_eur, check.diff = now, ours_eur, market, diff
            check.offers = [{"offer_id": r.id, "how": how, "eur": round(eur, 2)} for r, how, eur in found]
            if kind:  # how the market price was had: the same size, or from the € per ml
                check.offers.append({"kind": kind})
            session.add(check)
    return compared


def check_all(actor: str | None, http=None, sleep=time.sleep, job: dict | None = None) -> dict:
    """„Провери всички“: every competitor read again, then every product of ours in their markets checked."""
    with Session(_engine()) as session:
        ids = list(session.execute(select(Competitor.id).order_by(Competitor.id)).scalars())
    if not ids:
        raise MarketCheckError("Добави поне един конкурент в „Магазини“ → „Конкуренти“.")
    errors, read = [], 0
    for n, competitor_id in enumerate(ids, 1):
        if job is not None:
            job.update(stage_label=f"Чета каталога на конкурент {n} от {len(ids)}", done=n - 1, total=len(ids))
        try:
            read += read_competitor(competitor_id, http, sleep)
        except MarketCheckError as exc:
            errors.append(str(exc))
    if job is not None:
        job.update(stage="check", stage_label="Сравнявам с нашите продукти", done=len(ids))
    markets = {c["country"] for c in list_competitors()}
    copies = [c for c in _copies() if c["country"] in markets]
    compared = _check(copies)
    return {"competitors": len(ids), "products": read, "copies": len(copies), "compared": compared, "errors": errors}


def start_check_all(actor: str | None, http=None) -> str:
    with newbatch._lock:
        newbatch.busy(sync=True)  # a read of web shops: beside an AI job, not beside another read
        job_id = uuid.uuid4().hex[:12]
        newbatch._jobs[job_id] = {
            "id": job_id,
            "kind": "sync",
            "running": True,
            "stage": "fetch",
            "stage_label": "Чета каталозите на конкурентите",
            "done": 0,
            "total": 0,
            "error": None,
            "batch_id": None,
            "result": None,
            "cost_usd": None,
            "store": None,
            "started_at": time.time(),
            "finished_at": None,
        }
    job = newbatch._jobs[job_id]

    def work() -> None:
        try:
            r = check_all(actor, http, job=job)
            message = (
                f"Пазарът е проверен: {r['compared']} от {r['copies']} наши копия имат сравнение, "
                f"от {r['competitors']} конкурента ({r['products']} продукта)."
            )
            job["result"] = {"stores": [], "errors": r["errors"], "message": message}
        except Exception as exc:
            job["error"] = str(exc) if isinstance(exc, MarketCheckError) else f"{type(exc).__name__}: {exc}"
            job["result"] = {"stores": [], "errors": [job["error"]]}
        finally:
            job.update(running=False, finished_at=time.time())

    threading.Thread(target=work, daemon=True, name=f"market-{job_id}").start()
    return job_id


def check_product(product_id: int, http=None) -> dict:
    """„Провери пазара“ for one product: each competitor of its markets searched for it now (with barcodes)."""
    entry = catalog.entry_for(product_id, fresh=False)
    ids = list(dict.fromkeys(at["product_id"] for at in entry["stores"].values()))
    copies = _copies(ids)
    if not copies:
        raise KeyError(f"Няма продукт {product_id}.")
    markets = {c["country"] for c in copies if c["country"]}
    first = next((c["ours"] for c in copies if c["ours"].words), copies[0]["ours"])
    query = " ".join([first.brand, *sorted(first.words)]).strip() or first.title
    errors = []
    with Session(_engine()) as session:
        rivals = [
            (c.id, c.domain)
            for c in session.execute(select(Competitor).where(Competitor.country.in_(markets))).scalars()
        ]
    for competitor_id, domain in rivals:
        try:
            offers = m.search(domain, query, http)
        except m.MarketError as exc:
            errors.append(str(exc))
            continue
        with Session(_engine()) as session, session.begin():
            _save_offers(session, competitor_id, offers, whole=False)
    _check(copies)
    out = market(product_id)
    out["errors"] = errors
    return out


# ---- what the app shows -----------------------------------------------------------------------------------


def market(product_id: int) -> dict:
    """Per market: our copies with their price and the matched offers, from the last check."""
    entry = catalog.entry_for(product_id, fresh=False)
    stores = _stores()
    with Session(_engine()) as session:
        sps = {
            sp.id: sp
            for sp in session.execute(
                select(StoreProduct).where(
                    StoreProduct.product_id.in_([at["product_id"] for at in entry["stores"].values()])
                )
            ).scalars()
        }
        listed = {(at["product_id"], s) for s, at in entry["stores"].items()}
        sps = {i: sp for i, sp in sps.items() if (sp.product_id, sp.store_key) in listed}
        checks = {
            c.store_product_id: c
            for c in session.execute(select(MarketCheck).where(MarketCheck.store_product_id.in_(list(sps)))).scalars()
        }
        offer_ids = {o["offer_id"] for c in checks.values() for o in c.offers if "offer_id" in o}
        offers = {
            r.id: (r, comp)
            for r, comp in session.execute(
                select(CompetitorOffer, Competitor)
                .join(Competitor, Competitor.id == CompetitorOffer.competitor_id)
                .where(CompetitorOffer.id.in_(offer_ids))
            ).all()
        }
        prices = dict(
            session.execute(
                select(FieldRow.store_product_id, FieldRow.value).where(
                    FieldRow.store_product_id.in_(list(sps)), FieldRow.key == "price"
                )
            ).all()
        )
        rivals = set(session.execute(select(Competitor.country)).scalars())
        by_market: dict[str, dict] = {}
        for sp_id, sp in sps.items():
            info = stores.get(sp.store_key) or {}
            country = info.get("country") or "?"
            block = by_market.setdefault(country, {"country": country, "ours": [], "offers": {}, "checked_at": None})
            check = checks.get(sp_id)
            block["ours"].append(
                {
                    "store": sp.store_key,
                    "label": str(info.get("label") or sp.store_key).split(" (")[0],
                    "currency": info.get("currency"),
                    "price": _number(prices.get(sp_id)),
                    "eur": round(check.ours_eur, 2) if check and check.ours_eur else None,
                    "market_eur": round(check.market_eur, 2) if check and check.market_eur else None,
                    "diff": round(check.diff, 4) if check and check.diff is not None else None,
                    "by": next((o["kind"] for o in (check.offers if check else []) if "kind" in o), None),
                }
            )
            if check:
                at = check.checked_at.isoformat()
                block["checked_at"] = max(block["checked_at"] or at, at)
                for o in check.offers:
                    if "offer_id" not in o or o["offer_id"] not in offers:
                        continue
                    r, comp = offers[o["offer_id"]]
                    block["offers"][r.id] = {
                        "competitor": comp.label or comp.domain,
                        "domain": comp.domain,
                        "url": f"https://{comp.domain}/products/{r.handle}",
                        "title": r.title,
                        "ml": r.ml,
                        "price": r.price,
                        "currency": comp.currency,
                        "eur": o["eur"],
                        "per_ml": round(o["eur"] / r.ml, 2) if r.ml else None,
                        "available": r.available,
                        "how": o["how"],
                    }
        out = []
        for country, block in sorted(by_market.items()):
            block["offers"] = sorted(block["offers"].values(), key=lambda o: (not o["available"], o["per_ml"] or 1e9))
            block["competitors"] = country in rivals
            out.append(block)
    return {"product_id": product_id, "markets": out}


def summaries(product_ids: set[int] | None = None) -> dict[int, dict]:
    """product id -> {diff, checked} of its last check (the list's „Пазар“ column and filters)."""
    out: dict[int, dict] = {}
    with Session(_engine()) as session:
        q = select(StoreProduct.product_id, MarketCheck.diff, MarketCheck.checked_at).join(
            MarketCheck, MarketCheck.store_product_id == StoreProduct.id
        )
        for product_id, diff, at in session.execute(q):
            if product_ids is not None and product_id not in product_ids:
                continue
            out[product_id] = {"diff": diff, "checked_at": at.isoformat()}
    return out
