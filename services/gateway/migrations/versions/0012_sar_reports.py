"""SAR/STR filing object from a confirmed case (issue #296)

Adds the ``sar_reports`` table — the reporting pillar's missing *filing object*
(docs/AUDIT_CONSOLIDATION.md §6: the case funnel ended at ``confirmed``/``cleared``
with no spout). One SAR per case (``case_id`` UNIQUE → "create draft" is
idempotent at the DB level): a narrative draft, a statutory filing-deadline
clock (``filing_due_ts``), and a manager-gated terminal file / no-file decision
(``decision`` / ``filed_ref`` / ``rationale`` / ``actor``).

The NOT-NULL columns (``status``, ``narrative``) carry a ``server_default`` so the
table is safe to add to a populated Postgres database and any later column add
backfills (the D2/D1 lesson). The remaining decision columns are nullable (no
decision in force on a fresh draft). Additive only — no existing table changes.

Revision ID: 0012_sar_reports
Revises: 0011_customer_risk_rating
Create Date: 2026-06-23 00:00:00.000000
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0012_sar_reports"
down_revision: str | None = "0011_customer_risk_rating"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "sar_reports",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("status", sa.String(length=16), nullable=False, server_default="draft"),
        sa.Column("created_ts", sa.BigInteger(), nullable=False),
        sa.Column("updated_ts", sa.BigInteger(), nullable=False),
        sa.Column("narrative", sa.Text(), nullable=False, server_default=""),
        sa.Column("filing_due_ts", sa.BigInteger(), nullable=True),
        sa.Column("decision", sa.String(length=16), nullable=True),
        sa.Column("filed_ts", sa.BigInteger(), nullable=True),
        sa.Column("filed_ref", sa.String(length=128), nullable=True),
        sa.Column("rationale", sa.String(length=2000), nullable=True),
        sa.Column("actor", sa.String(length=128), nullable=True),
        sa.ForeignKeyConstraint(["case_id"], ["cases.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("case_id", name="uq_sar_reports_case_id"),
    )
    op.create_index(
        op.f("ix_sar_reports_case_id"), "sar_reports", ["case_id"], unique=False
    )
    op.create_index(
        op.f("ix_sar_reports_created_ts"), "sar_reports", ["created_ts"], unique=False
    )


def downgrade() -> None:
    op.drop_index(op.f("ix_sar_reports_created_ts"), table_name="sar_reports")
    op.drop_index(op.f("ix_sar_reports_case_id"), table_name="sar_reports")
    op.drop_table("sar_reports")
