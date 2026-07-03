"""conversational assistant tables (ADR 0012, issue #119)

Four tables: conversations + messages (the chat log replayed to the LLM
provider), the append-only assistant_actions audit (every tool invocation,
tagged source=assistant; no FK so audit never cascades away), and the
single-row assistant_config (admin-editable model id + enabled flag — the
API key is env-only by design and has no column here).

Revision ID: 0006_assistant
Revises: 0005_case_screening_run
Create Date: 2026-06-11 00:00:00.000000
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0006_assistant"
down_revision: str | None = "0005_case_screening_run"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "assistant_conversations",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("username", sa.String(length=128), nullable=False),
        sa.Column("title", sa.String(length=160), nullable=False),
        sa.Column("created_ts", sa.BigInteger(), nullable=False),
        sa.Column("updated_ts", sa.BigInteger(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        op.f("ix_assistant_conversations_username"),
        "assistant_conversations",
        ["username"],
        unique=False,
    )
    op.create_index(
        op.f("ix_assistant_conversations_created_ts"),
        "assistant_conversations",
        ["created_ts"],
        unique=False,
    )

    op.create_table(
        "assistant_messages",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("conversation_id", sa.String(length=32), nullable=False),
        sa.Column("ts", sa.BigInteger(), nullable=False),
        sa.Column("role", sa.String(length=16), nullable=False),
        sa.Column("content", sa.Text(), nullable=False),
        sa.Column("tool_calls", sa.JSON(), nullable=True),
        sa.Column("tool_call_id", sa.String(length=64), nullable=True),
        sa.Column("tool_name", sa.String(length=64), nullable=True),
        sa.ForeignKeyConstraint(
            ["conversation_id"], ["assistant_conversations.id"], ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        op.f("ix_assistant_messages_conversation_id"),
        "assistant_messages",
        ["conversation_id"],
        unique=False,
    )
    op.create_index(
        op.f("ix_assistant_messages_ts"), "assistant_messages", ["ts"], unique=False
    )

    op.create_table(
        "assistant_actions",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("ts", sa.BigInteger(), nullable=False),
        sa.Column("actor", sa.String(length=128), nullable=False),
        sa.Column("conversation_id", sa.String(length=32), nullable=False),
        sa.Column("tool", sa.String(length=64), nullable=False),
        sa.Column("args", sa.JSON(), nullable=False),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column("error", sa.String(length=512), nullable=True),
        sa.Column("detail", sa.JSON(), nullable=False),
        sa.Column("source", sa.String(length=16), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        op.f("ix_assistant_actions_ts"), "assistant_actions", ["ts"], unique=False
    )
    op.create_index(
        op.f("ix_assistant_actions_conversation_id"),
        "assistant_actions",
        ["conversation_id"],
        unique=False,
    )

    op.create_table(
        "assistant_config",
        sa.Column("id", sa.Integer(), autoincrement=False, nullable=False),
        sa.Column("model", sa.String(length=128), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("updated_ts", sa.BigInteger(), nullable=False),
        sa.Column("updated_by", sa.String(length=128), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )


def downgrade() -> None:
    op.drop_table("assistant_config")
    op.drop_index(op.f("ix_assistant_actions_conversation_id"), table_name="assistant_actions")
    op.drop_index(op.f("ix_assistant_actions_ts"), table_name="assistant_actions")
    op.drop_table("assistant_actions")
    op.drop_index(op.f("ix_assistant_messages_ts"), table_name="assistant_messages")
    op.drop_index(
        op.f("ix_assistant_messages_conversation_id"), table_name="assistant_messages"
    )
    op.drop_table("assistant_messages")
    op.drop_index(
        op.f("ix_assistant_conversations_created_ts"), table_name="assistant_conversations"
    )
    op.drop_index(
        op.f("ix_assistant_conversations_username"), table_name="assistant_conversations"
    )
    op.drop_table("assistant_conversations")
