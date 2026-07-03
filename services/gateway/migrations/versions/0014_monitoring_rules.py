"""Configurable monitoring rules + change audit (ADR 0017, "The Laboratory")

Adds the ``monitoring_rules`` table (a manager-editable, parameterized instance
of one of the three pilot typologies — structuring / velocity / high_risk_country)
and its immutable ``monitoring_rule_changes`` audit log, mirroring the
``watchlist_entries`` + ``watchlist_changes`` managed-entity + append-only-audit
pattern.

**Sandbox-only v1:** these rules drive the *simulation* surface
(``POST /monitoring/simulate``), not live ingest — the live monitor keeps running
the built-in defaults. So there is **no change to the ``alerts`` table** (a stored
rule never persists an alert) and **no change to live ingest behaviour**.

``rule_key`` is UNIQUE — that constraint is what makes the default-rule seeding
idempotent under the multi-worker startup race (issue #46). Both tables are brand
new, so no ``server_default`` backfill is needed (there are no existing rows).
Additive only — no existing table is touched.

Revision ID: 0014_monitoring_rules
Revises: 0013_ctr_reports
Create Date: 2026-06-24 00:00:00.000000
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0014_monitoring_rules"
down_revision: str | None = "0013_ctr_reports"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "monitoring_rules",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("rule_key", sa.String(length=64), nullable=False),
        sa.Column("name", sa.String(length=256), nullable=False),
        sa.Column("typology", sa.String(length=32), nullable=False),
        sa.Column("params", sa.JSON(), nullable=False),
        sa.Column("severity", sa.String(length=8), nullable=False, server_default="high"),
        sa.Column("score", sa.Float(), nullable=False, server_default="0.8"),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("version", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("created_ts", sa.BigInteger(), nullable=False),
        sa.Column("created_by", sa.String(length=128), nullable=False, server_default=""),
        sa.Column("updated_ts", sa.BigInteger(), nullable=False),
        sa.Column("updated_by", sa.String(length=128), nullable=False, server_default=""),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("rule_key", name="uq_monitoring_rules_rule_key"),
    )
    op.create_index(
        op.f("ix_monitoring_rules_rule_key"), "monitoring_rules", ["rule_key"], unique=False
    )
    op.create_index(
        op.f("ix_monitoring_rules_typology"), "monitoring_rules", ["typology"], unique=False
    )
    op.create_index(
        op.f("ix_monitoring_rules_enabled"), "monitoring_rules", ["enabled"], unique=False
    )
    op.create_index(
        op.f("ix_monitoring_rules_created_ts"), "monitoring_rules", ["created_ts"], unique=False
    )

    op.create_table(
        "monitoring_rule_changes",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("rule_id", sa.String(length=32), nullable=False),
        sa.Column("ts", sa.BigInteger(), nullable=False),
        sa.Column("actor", sa.String(length=128), nullable=False, server_default=""),
        sa.Column("type", sa.String(length=16), nullable=False),
        sa.Column("detail", sa.JSON(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        op.f("ix_monitoring_rule_changes_rule_id"),
        "monitoring_rule_changes",
        ["rule_id"],
        unique=False,
    )
    op.create_index(
        op.f("ix_monitoring_rule_changes_ts"),
        "monitoring_rule_changes",
        ["ts"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index(
        op.f("ix_monitoring_rule_changes_ts"), table_name="monitoring_rule_changes"
    )
    op.drop_index(
        op.f("ix_monitoring_rule_changes_rule_id"), table_name="monitoring_rule_changes"
    )
    op.drop_table("monitoring_rule_changes")
    op.drop_index(op.f("ix_monitoring_rules_created_ts"), table_name="monitoring_rules")
    op.drop_index(op.f("ix_monitoring_rules_enabled"), table_name="monitoring_rules")
    op.drop_index(op.f("ix_monitoring_rules_typology"), table_name="monitoring_rules")
    op.drop_index(op.f("ix_monitoring_rules_rule_key"), table_name="monitoring_rules")
    op.drop_table("monitoring_rules")
