"""Separate editable review from OCR output and preserve submitted supplier details."""

import sqlalchemy as sa

from alembic import op

revision = 'b5131047'
down_revision = 'b5131046'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('ai_quote_analysis_files', sa.Column('review', sa.JSON(), nullable=True))
    op.add_column('quote_items', sa.Column('offer_details', sa.JSON(), nullable=True))


def downgrade() -> None:
    op.drop_column('quote_items', 'offer_details')
    op.drop_column('ai_quote_analysis_files', 'review')
