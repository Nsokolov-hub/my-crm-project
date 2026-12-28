"""Encrypted document semantic vectors, generated lazily by the assistant worker."""

import sqlalchemy as sa

from alembic import op

revision = 'b5131053'
down_revision = 'b5131052'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('assistant_documents', sa.Column('encrypted_search_index', sa.Text(), nullable=True))
    op.add_column('assistant_documents', sa.Column('search_index_version', sa.Integer(), nullable=True))


def downgrade() -> None:
    op.drop_column('assistant_documents', 'search_index_version')
    op.drop_column('assistant_documents', 'encrypted_search_index')
