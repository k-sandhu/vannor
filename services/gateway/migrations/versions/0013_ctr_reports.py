"""CTR / threshold currency reporting obligation (issue #302)

Adds the ``ctr_reports`` table (+ its immutable ``ctr_events`` audit) — the
OBJECTIVE-reporting pillar's filing object, parallel to ``sar_reports``
(docs/AUDIT_CONSOLIDATION.md §6). A CTR obligation is the same-business-day cash
aggregate for a customer that met the configured threshold: an aggregate amount
+ currency, the constituent transaction refs, a statutory filing-deadline clock
(``filing_due_ts``), and a manager-gated terminal file / exempt decision
(``decision`` / ``filed_ref`` / ``rationale`` / ``actor``).

**One report per (customer, business_day, currency)** (UNIQUE → the per-ingest
aggregation is idempotent at the DB level: more same-day same-currency cash grows
the existing row rather than raising a duplicate, and currencies are never summed
across — a mixed-currency cash day yields one obligation per currency, each judged
against the threshold independently).

The NOT-NULL columns (``status``, ``amount``, ``currency``) carry a
``server_default`` so the table is safe to add to a populated Postgres database
and any later column add backfills (the D2/D1/SAR lesson). The remaining decision
columns are nullable (no decision in force on a fresh draft). Additive only — no
existing table changes.

Revision ID: 0013_ctr_reports
Revises: 0012_sar_reports
Create Date: 2026-06-23 00:00:00.000000
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0013_ctr_reports"
down_revision: str | None = "0012_sar_reports"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "ctr_reports",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("customer_id", sa.String(length=32), nullable=False),
        sa.Column("business_day", sa.String(length=10), nullable=False),
        sa.Column("status", sa.String(length=16), nullable=False, server_default="draft"),
        sa.Column("created_ts", sa.BigInteger(), nullable=False),
        sa.Column("updated_ts", sa.BigInteger(), nullable=False),
        sa.Column("amount", sa.Float(), nullable=False, server_default="0"),
        sa.Column("currency", sa.String(length=8), nullable=False, server_default="USD"),
        sa.Column("txn_refs", sa.JSON(), nullable=True),
        sa.Column("filing_due_ts", sa.BigInteger(), nullable=True),
        sa.Column("decision", sa.String(length=16), nullable=True),
        sa.Column("decided_ts", sa.BigInteger(), nullable=True),
        sa.Column("filed_ref", sa.String(length=128), nullable=True),
        sa.Column("rationale", sa.String(length=2000), nullable=True),
        sa.Column("actor", sa.String(length=128), nullable=True),
        sa.ForeignKeyConstraint(["customer_id"], ["customers.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "customer_id",
            "business_day",
            "currency",
            name="uq_ctr_customer_business_day_currency",
        ),
    )
    op.create_index(
        op.f("ix_ctr_reports_customer_id"), "ctr_reports", ["customer_id"], unique=False
    )
    op.create_index(
        op.f("ix_ctr_reports_business_day"), "ctr_reports", ["business_day"], unique=False
    )
    op.create_index(
        op.f("ix_ctr_reports_created_ts"), "ctr_reports", ["created_ts"], unique=False
    )

    op.create_table(
        "ctr_events",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("ctr_id", sa.String(length=32), nullable=False),
        sa.Column("ts", sa.BigInteger(), nullable=False),
        sa.Column("actor", sa.String(length=128), nullable=False, server_default=""),
        sa.Column("type", sa.String(length=16), nullable=False),
        sa.Column("text", sa.String(length=2000), nullable=True),
        sa.ForeignKeyConstraint(["ctr_id"], ["ctr_reports.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_ctr_events_ctr_id"), "ctr_events", ["ctr_id"], unique=False)
    op.create_index(op.f("ix_ctr_events_ts"), "ctr_events", ["ts"], unique=False)


def downgrade() -> None:
    op.drop_index(op.f("ix_ctr_events_ts"), table_name="ctr_events")
    op.drop_index(op.f("ix_ctr_events_ctr_id"), table_name="ctr_events")
    op.drop_table("ctr_events")
    op.drop_index(op.f("ix_ctr_reports_created_ts"), table_name="ctr_reports")
    op.drop_index(op.f("ix_ctr_reports_business_day"), table_name="ctr_reports")
    op.drop_index(op.f("ix_ctr_reports_customer_id"), table_name="ctr_reports")
    op.drop_table("ctr_reports")
