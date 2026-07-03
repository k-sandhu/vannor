"""client/KYC document attachments (ADR 0014)

One polymorphic ``documents`` table: KYC / evidence files (PDF / JPEG / PNG)
attached to a customer OR a case. The bytes live in MinIO (bucket
``client-documents``); this row is the metadata + provenance link. Append-only —
each upload also appends an immutable CustomerEvent/CaseEvent of type="document".
No FK on (owner_type, owner_id): the owner is polymorphic and customers/cases are
never hard-deleted, so audit can never cascade away.

Revision ID: 0007_documents
Revises: 0006_assistant
Create Date: 2026-06-18 00:00:00.000000
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0007_documents"
down_revision: str | None = "0006_assistant"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "documents",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("owner_type", sa.String(length=16), nullable=False),
        sa.Column("owner_id", sa.String(length=32), nullable=False),
        sa.Column("ts", sa.BigInteger(), nullable=False),
        sa.Column("uploaded_by", sa.String(length=128), nullable=False),
        sa.Column("doc_type", sa.String(length=24), nullable=False),
        sa.Column("filename", sa.String(length=512), nullable=False),
        sa.Column("content_type", sa.String(length=128), nullable=False),
        sa.Column("size_bytes", sa.Integer(), nullable=False),
        sa.Column("object_key", sa.String(length=512), nullable=False),
        sa.Column("sha256", sa.String(length=64), nullable=True),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_documents_owner_type"), "documents", ["owner_type"], unique=False)
    op.create_index(op.f("ix_documents_owner_id"), "documents", ["owner_id"], unique=False)
    op.create_index(op.f("ix_documents_ts"), "documents", ["ts"], unique=False)


def downgrade() -> None:
    op.drop_index(op.f("ix_documents_ts"), table_name="documents")
    op.drop_index(op.f("ix_documents_owner_id"), table_name="documents")
    op.drop_index(op.f("ix_documents_owner_type"), table_name="documents")
    op.drop_table("documents")
