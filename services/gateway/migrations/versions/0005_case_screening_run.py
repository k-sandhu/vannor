"""case screening-run linkage

Adds an optional pointer from a case back to the screening run that produced the
matched hit. The column is nullable because monitoring-origin cases may not have
a screening run.

Revision ID: 0005_case_screening_run
Revises: 0004_admin_events
Create Date: 2026-06-10 00:00:00.000000
"""
from __future__ import annotations

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = "0005_case_screening_run"
down_revision: str | None = "0004_admin_events"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("cases", schema=None) as batch_op:
        batch_op.add_column(sa.Column("screening_run_id", sa.String(length=32), nullable=True))
        batch_op.create_index(batch_op.f("ix_cases_screening_run_id"), ["screening_run_id"], unique=False)


def downgrade() -> None:
    with op.batch_alter_table("cases", schema=None) as batch_op:
        batch_op.drop_index(batch_op.f("ix_cases_screening_run_id"))
        batch_op.drop_column("screening_run_id")
