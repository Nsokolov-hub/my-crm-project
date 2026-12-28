"""Position outcomes and retained procurement analytics reports."""

import sqlalchemy as sa

from alembic import op

revision = "b5131052"
down_revision = "b5131051"
branch_labels = None
depends_on = None


def entity_columns():
    return [
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
    ]


def upgrade() -> None:
    op.create_table(
        "analytics_position_outcomes",
        *entity_columns(),
        sa.Column("item_id", sa.String(36), sa.ForeignKey("request_items.id"), nullable=False, unique=True),
        sa.Column("item_revision", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("primary_reason", sa.String(80)),
        sa.Column("additional_reasons", sa.JSON(), nullable=False),
        sa.Column("comment", sa.Text(), nullable=False),
        sa.Column("author_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("decided_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_table(
        "analytics_procurement_reports",
        *entity_columns(),
        sa.Column("owner_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("date_from", sa.Date(), nullable=False),
        sa.Column("date_to", sa.Date(), nullable=False),
        sa.Column("schedule_key", sa.String(30)),
        sa.Column("methodology", sa.String(30), nullable=False),
        sa.Column("filters", sa.JSON(), nullable=False),
        sa.Column("snapshot", sa.JSON(), nullable=False),
        sa.Column("access", sa.JSON(), nullable=False),
        sa.UniqueConstraint("owner_id", "schedule_key"),
    )
    op.create_index(
        "ix_analytics_procurement_reports_owner_id", "analytics_procurement_reports", ["owner_id"]
    )


def downgrade() -> None:
    op.drop_table("analytics_procurement_reports")
    op.drop_table("analytics_position_outcomes")
