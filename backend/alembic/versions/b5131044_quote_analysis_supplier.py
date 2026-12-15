"""Remember the supplier chosen when a quote screenshot is queued."""

import sqlalchemy as sa

from alembic import op

revision = 'b5131044'
down_revision = 'b5131043'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        'ai_quote_analyses',
        sa.Column('supplier_id', sa.String(36), sa.ForeignKey('counterparties.id')),
    )


def downgrade() -> None:
    op.drop_column('ai_quote_analyses', 'supplier_id')
