"""competitors, their offers and our market checks (decisions #54)

Revision ID: c4e8a1f3b2d7
Revises: b3d1f0c2a7e9
Create Date: 2026-12-20

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "c4e8a1f3b2d7"
down_revision: str | Sequence[str] | None = "b3d1f0c2a7e9"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "competitors",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("domain", sa.String(255), nullable=False),
        sa.Column("country", sa.String(2), nullable=False),
        sa.Column("label", sa.String(), nullable=True),
        sa.Column("kind", sa.String(16), nullable=False, server_default="shopify"),
        sa.Column("currency", sa.String(3), nullable=True),
        sa.Column("read_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("products", sa.Integer(), nullable=True),
        sa.Column("error", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("domain", "country"),
    )
    op.create_table(
        "competitor_offers",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("competitor_id", sa.Integer(), sa.ForeignKey("competitors.id", ondelete="CASCADE"), nullable=False),
        sa.Column("variant_id", sa.String(32), nullable=False),
        sa.Column("handle", sa.String(255), nullable=False),
        sa.Column("title", sa.Text(), nullable=False),
        sa.Column("vendor", sa.String(), nullable=True),
        sa.Column("barcode", sa.String(14), nullable=True),
        sa.Column("ml", sa.Float(), nullable=True),
        sa.Column("tester", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("price", sa.Float(), nullable=False),
        sa.Column("available", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("read_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("competitor_id", "variant_id"),
    )
    op.create_index("ix_competitor_offers_competitor_id", "competitor_offers", ["competitor_id"])
    op.create_index("ix_competitor_offers_barcode", "competitor_offers", ["barcode"])
    op.create_table(
        "market_checks",
        sa.Column(
            "store_product_id",
            sa.Integer(),
            sa.ForeignKey("store_products.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("checked_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("ours_eur", sa.Float(), nullable=True),
        sa.Column("market_eur", sa.Float(), nullable=True),
        sa.Column("diff", sa.Float(), nullable=True),
        sa.Column("offers", postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default="[]"),
    )


def downgrade() -> None:
    op.drop_table("market_checks")
    op.drop_table("competitor_offers")
    op.drop_table("competitors")
