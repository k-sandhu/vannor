"""customer KYC / EDD fields (issue #269, Track D2)

Additive columns on ``customers`` that turn the Workbench from "presence of data"
into "readiness and rationale": KYC review dates, risk-reason chips, source-of-
funds / source-of-wealth review state, occupation / business activity, and
expected activity. Display/context only — these do **not** change the risk band
(the R1 rating-engine fix is a separate epic).

The NOT NULL columns carry a ``server_default`` so adding them to an existing
Postgres ``customers`` table backfills the prior rows (``ADD COLUMN NOT NULL``
without a default fails on a populated table). The defaults match the ORM's
Python-side defaults (``[]`` / ``"unknown"``).

Revision ID: 0009_customer_kyc_edd
Revises: 0008_assistant_tool_activity
Create Date: 2026-06-23 00:00:00.000000
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0009_customer_kyc_edd"
down_revision: str | None = "0008_assistant_tool_activity"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("customers", schema=None) as batch_op:
        batch_op.add_column(sa.Column("kyc_review_ts", sa.BigInteger(), nullable=True))
        batch_op.add_column(sa.Column("next_review_ts", sa.BigInteger(), nullable=True))
        batch_op.add_column(
            sa.Column("risk_reasons", sa.JSON(), nullable=False, server_default="[]")
        )
        batch_op.add_column(
            sa.Column(
                "sof_status", sa.String(length=16), nullable=False, server_default="unknown"
            )
        )
        batch_op.add_column(
            sa.Column(
                "sow_status", sa.String(length=16), nullable=False, server_default="unknown"
            )
        )
        batch_op.add_column(sa.Column("occupation", sa.String(length=256), nullable=True))
        batch_op.add_column(
            sa.Column("business_activity", sa.String(length=256), nullable=True)
        )
        batch_op.add_column(
            sa.Column("expected_monthly_turnover", sa.Float(), nullable=True)
        )
        batch_op.add_column(
            sa.Column("expected_currencies", sa.JSON(), nullable=False, server_default="[]")
        )


def downgrade() -> None:
    with op.batch_alter_table("customers", schema=None) as batch_op:
        batch_op.drop_column("expected_currencies")
        batch_op.drop_column("expected_monthly_turnover")
        batch_op.drop_column("business_activity")
        batch_op.drop_column("occupation")
        batch_op.drop_column("sow_status")
        batch_op.drop_column("sof_status")
        batch_op.drop_column("risk_reasons")
        batch_op.drop_column("next_review_ts")
        batch_op.drop_column("kyc_review_ts")
