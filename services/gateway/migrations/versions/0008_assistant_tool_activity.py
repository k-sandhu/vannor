"""assistant tool-activity persistence (resumed chats keep their cards)

Adds three nullable columns to ``assistant_messages`` so reopening a conversation
can rebuild the tool-activity chips + per-record deep-link "Open" cards the live
session showed (issue #197): ``tool_status`` (ok|refused|error), ``tool_detail``
(the compact audit summary the chip is built from), and ``links`` (the
server-derived ``{type,id,ref,label}`` descriptors). Only ``tool`` messages
populate them; existing rows stay NULL and simply replay without cards.

Revision ID: 0008_assistant_tool_activity
Revises: 0007_documents
Create Date: 2026-06-18 00:00:00.000000
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0008_assistant_tool_activity"
down_revision: str | None = "0007_documents"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("assistant_messages") as batch:
        batch.add_column(sa.Column("tool_status", sa.String(length=16), nullable=True))
        batch.add_column(sa.Column("tool_detail", sa.JSON(), nullable=True))
        batch.add_column(sa.Column("links", sa.JSON(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("assistant_messages") as batch:
        batch.drop_column("links")
        batch.drop_column("tool_detail")
        batch.drop_column("tool_status")
