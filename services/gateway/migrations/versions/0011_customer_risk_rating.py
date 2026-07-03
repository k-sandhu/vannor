"""customer risk-rating engine (issue #290, audit R1)

Decouples the customer CDD risk **rating** from the sanctions-match score. Adds
the rationale + override columns on ``customers`` and an append-only, effective-
dated ``customer_risk_ratings`` history table so a past rating is reconstructable
(FATF R.10 governance).

The new ``customers`` columns:
  * ``risk_factors``           — JSON, the engine's factor breakdown (NOT NULL,
                                 ``server_default='[]'`` so existing rows backfill);
  * ``risk_override_band``     — nullable; a manager override that supersedes the
                                 computed band (both retained);
  * ``risk_override_by/ts/rationale`` — who overrode, when, and why.

``ADD COLUMN NOT NULL`` without a default fails on a populated Postgres table, so
``risk_factors`` carries a ``server_default`` (the D2/D1 lesson). The override
columns are nullable (no override in force on existing rows).

Revision ID: 0011_customer_risk_rating
Revises: 0010_document_review
Create Date: 2026-06-23 00:00:00.000000
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0011_customer_risk_rating"
down_revision: str | None = "0010_document_review"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("customers", schema=None) as batch_op:
        batch_op.add_column(
            sa.Column("risk_factors", sa.JSON(), nullable=False, server_default="[]")
        )
        batch_op.add_column(sa.Column("risk_override_band", sa.String(length=8), nullable=True))
        batch_op.add_column(sa.Column("risk_override_by", sa.String(length=128), nullable=True))
        batch_op.add_column(sa.Column("risk_override_ts", sa.BigInteger(), nullable=True))
        batch_op.add_column(
            sa.Column("risk_override_rationale", sa.String(length=2000), nullable=True)
        )

    op.create_table(
        "customer_risk_ratings",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("customer_id", sa.String(length=32), nullable=False),
        sa.Column("ts", sa.BigInteger(), nullable=False),
        sa.Column("source", sa.String(length=16), nullable=False),
        sa.Column("band", sa.String(length=8), nullable=False),
        sa.Column("score", sa.Float(), nullable=False),
        sa.Column("factors", sa.JSON(), nullable=False, server_default="[]"),
        sa.Column("actor", sa.String(length=128), nullable=False),
        sa.Column("rationale", sa.String(length=2000), nullable=True),
        sa.ForeignKeyConstraint(["customer_id"], ["customers.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        op.f("ix_customer_risk_ratings_customer_id"),
        "customer_risk_ratings",
        ["customer_id"],
        unique=False,
    )
    op.create_index(
        op.f("ix_customer_risk_ratings_ts"),
        "customer_risk_ratings",
        ["ts"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index(op.f("ix_customer_risk_ratings_ts"), table_name="customer_risk_ratings")
    op.drop_index(
        op.f("ix_customer_risk_ratings_customer_id"), table_name="customer_risk_ratings"
    )
    op.drop_table("customer_risk_ratings")
    with op.batch_alter_table("customers", schema=None) as batch_op:
        batch_op.drop_column("risk_override_rationale")
        batch_op.drop_column("risk_override_ts")
        batch_op.drop_column("risk_override_by")
        batch_op.drop_column("risk_override_band")
        batch_op.drop_column("risk_factors")
