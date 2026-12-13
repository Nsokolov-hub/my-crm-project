"""Queue scanned supplier quotes for the CRM assistant."""

import sqlalchemy as sa

from alembic import op

revision = 'b5131043'
down_revision = 'b5131042'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'ai_quote_analyses',
        sa.Column('id', sa.String(36), primary_key=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('version', sa.Integer(), nullable=False),
        sa.Column('request_id', sa.String(36), sa.ForeignKey('requests.id'), nullable=False),
        sa.Column('author_id', sa.String(36), sa.ForeignKey('users.id'), nullable=False),
    )
    op.create_index('ix_ai_quote_analyses_request_id', 'ai_quote_analyses', ['request_id'])
    op.create_table(
        'ai_quote_analysis_files',
        sa.Column('id', sa.String(36), primary_key=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('version', sa.Integer(), nullable=False),
        sa.Column('analysis_id', sa.String(36), sa.ForeignKey('ai_quote_analyses.id'), nullable=False),
        sa.Column('file_id', sa.String(36), sa.ForeignKey('files.id'), nullable=False),
        sa.Column('status', sa.String(16), nullable=False),
        sa.Column('attempts', sa.Integer(), nullable=False),
        sa.Column('available_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('error', sa.String(320)),
        sa.Column('result', sa.JSON(none_as_null=True)),
        sa.CheckConstraint("status IN ('queued','processing','completed','failed')"),
        sa.UniqueConstraint('analysis_id', 'file_id'),
    )
    op.create_index('ix_ai_quote_analysis_files_analysis_id', 'ai_quote_analysis_files', ['analysis_id'])
    op.create_index('ix_ai_quote_analysis_files_queue', 'ai_quote_analysis_files', ['status', 'available_at'])


def downgrade() -> None:
    op.drop_table('ai_quote_analysis_files')
    op.drop_table('ai_quote_analyses')
