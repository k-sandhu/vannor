"""document review status + expiry (issue #238, Track D1)

Additive columns on ``documents`` that turn a list of uploaded files into
reviewed, dated evidence: a review decision (``review_status``), who/when it was
reviewed (``reviewed_by`` / ``reviewed_ts``), the document's validity horizon
(``expiry_date``, ISO ``YYYY-MM-DD``), and a rejection reason. These back the
Workbench readiness panels (#266 case, #268 customer); the broader document
workflow (#239) builds on them.

``review_status`` is NOT NULL with a ``server_default='pending'`` so adding it to
an existing Postgres ``documents`` table backfills the prior rows (an
``ADD COLUMN NOT NULL`` without a default fails on a populated table — the D2
(#285) lesson). The default matches the ORM's Python-side default. The remaining
columns are nullable. Append-only model — there is no data-mutating downgrade
beyond dropping the columns.

Revision ID: 0010_document_review
Revises: 0009_customer_kyc_edd
Create Date: 2026-06-23 00:00:00.000000
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0010_document_review"
down_revision: str | None = "0009_customer_kyc_edd"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("documents", schema=None) as batch_op:
        batch_op.add_column(
            sa.Column(
                "review_status",
                sa.String(length=16),
                nullable=False,
                server_default="pending",
            )
        )
        batch_op.add_column(sa.Column("reviewed_by", sa.String(length=128), nullable=True))
        batch_op.add_column(sa.Column("reviewed_ts", sa.BigInteger(), nullable=True))
        batch_op.add_column(sa.Column("expiry_date", sa.String(length=10), nullable=True))
        batch_op.add_column(
            sa.Column("rejection_reason", sa.String(length=512), nullable=True)
        )


def downgrade() -> None:
    with op.batch_alter_table("documents", schema=None) as batch_op:
        batch_op.drop_column("rejection_reason")
        batch_op.drop_column("expiry_date")
        batch_op.drop_column("reviewed_ts")
        batch_op.drop_column("reviewed_by")
        batch_op.drop_column("review_status")
