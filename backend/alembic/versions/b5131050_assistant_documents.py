"""Private assistant documents and confirmed knowledge versions."""

import sqlalchemy as sa

from alembic import op

revision = 'b5131050'
down_revision = 'b5131049'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'assistant_documents',
        sa.Column('id', sa.String(36), primary_key=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('version', sa.Integer, nullable=False),
        sa.Column('owner_id', sa.String(36), sa.ForeignKey('users.id'), nullable=False),
        sa.Column('context_key', sa.String(64), nullable=False),
        sa.Column('context_ref', sa.JSON, nullable=False),
        sa.Column('thread_id', sa.String(36), nullable=False),
        sa.Column('name', sa.String(250), nullable=False),
        sa.Column('media_type', sa.String(100), nullable=False),
        sa.Column('size', sa.Integer, nullable=False),
        sa.Column('sha256', sa.String(64), nullable=False),
        sa.Column('storage_key', sa.String(200), nullable=False, unique=True),
        sa.Column('status', sa.String(16), nullable=False),
        sa.Column('attempts', sa.Integer, nullable=False),
        sa.Column('available_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('error', sa.String(320)),
        sa.Column('processed_fragments', sa.Integer, nullable=False),
        sa.Column('started_at', sa.DateTime(timezone=True)),
        sa.Column('finished_at', sa.DateTime(timezone=True)),
        sa.Column('encrypted_fragments', sa.Text),
        sa.Column('published_at', sa.DateTime(timezone=True)),
        sa.Column('published_by', sa.String(36), sa.ForeignKey('users.id')),
        sa.Column('category', sa.String(40)),
        sa.Column('supersedes_id', sa.String(36), sa.ForeignKey('assistant_documents.id')),
        sa.Column('outdated', sa.Boolean, nullable=False),
        sa.CheckConstraint("status IN ('queued','processing','ready','failed','rejected','removed')"),
    )
    op.create_index('ix_assistant_documents_thread', 'assistant_documents', ['owner_id', 'context_key', 'thread_id'])
    op.create_index('ix_assistant_documents_queue', 'assistant_documents', ['status', 'available_at'])


def downgrade() -> None:
    op.drop_table('assistant_documents')
