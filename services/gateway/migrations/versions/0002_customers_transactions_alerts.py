"""customers, transactions, alerts

Adds the customer master (+ its audit log), the ingested transaction store, and
the first-class alert entity (ADR 0007). Hand-written to mirror the baseline
style; ``tests/test_migrations.py`` guards it against model drift.

Revision ID: 0002_customers_txn_alerts
Revises: 0001_baseline
Create Date: 2026-06-07 00:00:00.000000

The revision id is the SHORT form on purpose: Alembic's default
``alembic_version.version_num`` column is ``VARCHAR(32)``, and the longer
``0002_customers_transactions_alerts`` (35 chars) cannot be stored on Postgres
(``value too long``) — only SQLite, which ignores varchar lengths, ever
accepted it. The short id is also what every applied Postgres volume is
stamped with. Keep revision ids ≤ 32 chars.
"""
from __future__ import annotations

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = "0002_customers_txn_alerts"
down_revision: str | None = "0001_baseline"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "customers",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("seq", sa.Integer(), nullable=False),
        sa.Column("ref", sa.String(length=32), nullable=False),
        sa.Column("created_ts", sa.BigInteger(), nullable=False),
        sa.Column("updated_ts", sa.BigInteger(), nullable=False),
        sa.Column("name", sa.String(length=512), nullable=False),
        sa.Column("schema", sa.String(length=32), nullable=False),
        sa.Column("nationality", sa.String(length=64), nullable=True),
        sa.Column("branch", sa.String(length=128), nullable=False),
        sa.Column("birth_date", sa.String(length=64), nullable=True),
        sa.Column("risk", sa.String(length=8), nullable=False),
        sa.Column("risk_score", sa.Float(), nullable=False),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column("screening_run_id", sa.String(length=32), nullable=True),
        sa.Column("screened_ts", sa.BigInteger(), nullable=True),
        sa.Column("created_by", sa.String(length=128), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("seq"),
    )
    with op.batch_alter_table("customers", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_customers_created_ts"), ["created_ts"], unique=False)
        batch_op.create_index(batch_op.f("ix_customers_ref"), ["ref"], unique=True)
        batch_op.create_index(batch_op.f("ix_customers_status"), ["status"], unique=False)

    op.create_table(
        "customer_events",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("customer_id", sa.String(length=32), nullable=False),
        sa.Column("ts", sa.BigInteger(), nullable=False),
        sa.Column("actor", sa.String(length=128), nullable=False),
        sa.Column("type", sa.String(length=16), nullable=False),
        sa.Column("from_status", sa.String(length=16), nullable=True),
        sa.Column("to_status", sa.String(length=16), nullable=True),
        sa.Column("text", sa.String(length=2000), nullable=True),
        sa.Column("is_system", sa.Boolean(), nullable=False),
        sa.ForeignKeyConstraint(["customer_id"], ["customers.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    with op.batch_alter_table("customer_events", schema=None) as batch_op:
        batch_op.create_index(
            batch_op.f("ix_customer_events_customer_id"), ["customer_id"], unique=False
        )
        batch_op.create_index(batch_op.f("ix_customer_events_ts"), ["ts"], unique=False)

    op.create_table(
        "transactions",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("ref", sa.String(length=64), nullable=False),
        sa.Column("customer_id", sa.String(length=32), nullable=True),
        sa.Column("ts", sa.BigInteger(), nullable=False),
        sa.Column("amount", sa.Float(), nullable=False),
        sa.Column("currency", sa.String(length=8), nullable=False),
        sa.Column("direction", sa.String(length=8), nullable=False),
        sa.Column("channel", sa.String(length=16), nullable=False),
        sa.Column("counterparty_name", sa.String(length=512), nullable=True),
        sa.Column("counterparty_country", sa.String(length=64), nullable=True),
        sa.Column("description", sa.String(length=512), nullable=True),
        sa.Column("ingest_batch_id", sa.String(length=32), nullable=True),
        sa.Column("ingested_ts", sa.BigInteger(), nullable=False),
        sa.ForeignKeyConstraint(["customer_id"], ["customers.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    with op.batch_alter_table("transactions", schema=None) as batch_op:
        batch_op.create_index(
            batch_op.f("ix_transactions_customer_id"), ["customer_id"], unique=False
        )
        batch_op.create_index(
            batch_op.f("ix_transactions_ingest_batch_id"), ["ingest_batch_id"], unique=False
        )
        batch_op.create_index(batch_op.f("ix_transactions_ref"), ["ref"], unique=False)
        batch_op.create_index(batch_op.f("ix_transactions_ts"), ["ts"], unique=False)

    op.create_table(
        "alerts",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("seq", sa.Integer(), nullable=False),
        sa.Column("ref", sa.String(length=32), nullable=False),
        sa.Column("created_ts", sa.BigInteger(), nullable=False),
        sa.Column("updated_ts", sa.BigInteger(), nullable=False),
        sa.Column("source", sa.String(length=16), nullable=False),
        sa.Column("typology", sa.String(length=32), nullable=False),
        sa.Column("severity", sa.String(length=8), nullable=False),
        sa.Column("score", sa.Float(), nullable=False),
        sa.Column("customer_id", sa.String(length=32), nullable=True),
        sa.Column("subject_name", sa.String(length=512), nullable=False),
        sa.Column("entity_id", sa.String(length=256), nullable=True),
        sa.Column("detail", sa.JSON(), nullable=False),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column("case_id", sa.String(length=32), nullable=True),
        sa.Column("assignee", sa.String(length=128), nullable=False),
        sa.Column("resolved_by", sa.String(length=128), nullable=True),
        sa.Column("resolved_ts", sa.BigInteger(), nullable=True),
        sa.Column("resolution", sa.String(length=2000), nullable=True),
        sa.ForeignKeyConstraint(["customer_id"], ["customers.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["case_id"], ["cases.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("seq"),
    )
    with op.batch_alter_table("alerts", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_alerts_case_id"), ["case_id"], unique=False)
        batch_op.create_index(batch_op.f("ix_alerts_created_ts"), ["created_ts"], unique=False)
        batch_op.create_index(batch_op.f("ix_alerts_customer_id"), ["customer_id"], unique=False)
        batch_op.create_index(batch_op.f("ix_alerts_entity_id"), ["entity_id"], unique=False)
        batch_op.create_index(batch_op.f("ix_alerts_ref"), ["ref"], unique=True)
        batch_op.create_index(batch_op.f("ix_alerts_severity"), ["severity"], unique=False)
        batch_op.create_index(batch_op.f("ix_alerts_source"), ["source"], unique=False)
        batch_op.create_index(batch_op.f("ix_alerts_status"), ["status"], unique=False)
        batch_op.create_index(batch_op.f("ix_alerts_typology"), ["typology"], unique=False)


def downgrade() -> None:
    with op.batch_alter_table("alerts", schema=None) as batch_op:
        batch_op.drop_index(batch_op.f("ix_alerts_typology"))
        batch_op.drop_index(batch_op.f("ix_alerts_status"))
        batch_op.drop_index(batch_op.f("ix_alerts_source"))
        batch_op.drop_index(batch_op.f("ix_alerts_severity"))
        batch_op.drop_index(batch_op.f("ix_alerts_ref"))
        batch_op.drop_index(batch_op.f("ix_alerts_entity_id"))
        batch_op.drop_index(batch_op.f("ix_alerts_customer_id"))
        batch_op.drop_index(batch_op.f("ix_alerts_created_ts"))
        batch_op.drop_index(batch_op.f("ix_alerts_case_id"))
    op.drop_table("alerts")

    with op.batch_alter_table("transactions", schema=None) as batch_op:
        batch_op.drop_index(batch_op.f("ix_transactions_ts"))
        batch_op.drop_index(batch_op.f("ix_transactions_ref"))
        batch_op.drop_index(batch_op.f("ix_transactions_ingest_batch_id"))
        batch_op.drop_index(batch_op.f("ix_transactions_customer_id"))
    op.drop_table("transactions")

    with op.batch_alter_table("customer_events", schema=None) as batch_op:
        batch_op.drop_index(batch_op.f("ix_customer_events_ts"))
        batch_op.drop_index(batch_op.f("ix_customer_events_customer_id"))
    op.drop_table("customer_events")

    with op.batch_alter_table("customers", schema=None) as batch_op:
        batch_op.drop_index(batch_op.f("ix_customers_status"))
        batch_op.drop_index(batch_op.f("ix_customers_ref"))
        batch_op.drop_index(batch_op.f("ix_customers_created_ts"))
    op.drop_table("customers")
