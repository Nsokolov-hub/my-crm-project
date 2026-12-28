"""Individual assistant access and reusable quote transport values."""

import sqlalchemy as sa

from alembic import op

revision = 'b5131048'
down_revision = 'b5131047'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('users', sa.Column('ai_enabled', sa.Boolean(), nullable=False, server_default=sa.false()))
    op.create_table('quote_transport_values',
                    sa.Column('kind', sa.String(32), primary_key=True),
                    sa.Column('value', sa.String(80), primary_key=True))


def downgrade() -> None:
    op.drop_table('quote_transport_values')
    op.drop_column('users', 'ai_enabled')
