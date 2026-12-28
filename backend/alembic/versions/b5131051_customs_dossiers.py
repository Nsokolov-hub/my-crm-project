"""Private customs batches and review rows."""

import sqlalchemy as sa

from alembic import op

revision = 'b5131051'
down_revision = 'b5131050'
branch_labels = None
depends_on = None


def entity_columns():
    return [sa.Column('id', sa.String(36), primary_key=True),
            sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
            sa.Column('version', sa.Integer(), nullable=False)]


def upgrade() -> None:
    op.create_table('customs_batches', *entity_columns(),
                    sa.Column('owner_id', sa.String(36), sa.ForeignKey('users.id'), nullable=False),
                    sa.Column('title', sa.String(250), nullable=False),
                    sa.Column('origin', sa.JSON(), nullable=False),
                    sa.Column('request_ids', sa.JSON(), nullable=False),
                    sa.Column('columns', sa.JSON(), nullable=False),
                    sa.Column('stage', sa.String(20), nullable=False),
                    sa.Column('import_status', sa.String(20), nullable=False),
                    sa.Column('import_error', sa.String(500)),
                    sa.Column('import_available_at', sa.DateTime(timezone=True)),
                    sa.Column('import_attempts', sa.Integer(), nullable=False),
                    sa.Column('source_file', sa.JSON()))
    op.create_index('ix_customs_batches_owner_id', 'customs_batches', ['owner_id'])
    op.create_table('customs_rows', *entity_columns(),
                    sa.Column('batch_id', sa.String(36), sa.ForeignKey('customs_batches.id', ondelete='CASCADE'), nullable=False),
                    sa.Column('position', sa.Integer(), nullable=False),
                    sa.Column('original', sa.JSON(), nullable=False),
                    sa.Column('fields', sa.JSON(), nullable=False),
                    sa.Column('sources', sa.JSON(), nullable=False),
                    sa.Column('suggestions', sa.JSON(), nullable=False),
                    sa.Column('issues', sa.JSON(), nullable=False),
                    sa.Column('history', sa.JSON(), nullable=False),
                    sa.Column('check_status', sa.String(20), nullable=False),
                    sa.Column('available_at', sa.DateTime(timezone=True)),
                    sa.Column('attempts', sa.Integer(), nullable=False),
                    sa.Column('review_status', sa.String(20), nullable=False),
                    sa.Column('reviewer_id', sa.String(36), sa.ForeignKey('users.id')),
                    sa.Column('reviewed_at', sa.DateTime(timezone=True)),
                    sa.Column('resolution', sa.String(2000)),
                    sa.Column('external_search', sa.Boolean(), nullable=False),
                    sa.UniqueConstraint('batch_id', 'position'))
    op.create_index('ix_customs_rows_batch_id', 'customs_rows', ['batch_id'])
    op.create_index('ix_customs_row_queue', 'customs_rows', ['check_status', 'available_at'])


def downgrade() -> None:
    op.drop_table('customs_rows')
    op.drop_table('customs_batches')
