"""competitors' prices moved to PricePilot: its tables go (decisions #54)

Revision ID: d5f9b2a4c3e8
Revises: c4e8a1f3b2d7
Create Date: 2026-12-21

"""

from collections.abc import Sequence

from alembic import op

revision: str = "d5f9b2a4c3e8"
down_revision: str | Sequence[str] | None = "c4e8a1f3b2d7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute("DROP TABLE IF EXISTS market_checks")
    op.execute("DROP TABLE IF EXISTS competitor_offers")
    op.execute("DROP TABLE IF EXISTS competitors")


def downgrade() -> None:
    pass  # the feature lives in PricePilot now
