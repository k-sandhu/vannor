"""admin events (user-lifecycle audit)

Adds the append-only ``admin_events`` audit table backing the /admin user
lifecycle surface (ADR 0008). Hand-written to mirror the baseline style;
``tests/test_migrations.py`` guards it against model drift.

Revision ID: 0004_admin_events
Revises: 0003_entity_identifiers
Create Date: 2026-06-09 00:00:00.000000

Reminder: revision ids must stay ≤ 32 chars (alembic_version is VARCHAR(32)
on Postgres — see 0002's docstring for the incident).
"""
from __future__ import annotations

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = "0004_admin_events"
down_revision: str | None = "0003_entity_identifiers"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "admin_events",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("ts", sa.BigInteger(), nullable=False),
        sa.Column("actor", sa.String(length=128), nullable=False),
        sa.Column("action", sa.String(length=32), nullable=False),
        sa.Column("target_username", sa.String(length=128), nullable=False),
        sa.Column("target_id", sa.String(length=64), nullable=False),
        sa.Column("detail", sa.JSON(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    with op.batch_alter_table("admin_events", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_admin_events_ts"), ["ts"], unique=False)


def downgrade() -> None:
    with op.batch_alter_table("admin_events", schema=None) as batch_op:
        batch_op.drop_index(batch_op.f("ix_admin_events_ts"))
    op.drop_table("admin_events")
