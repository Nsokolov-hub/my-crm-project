"""Retain deleted chat messages and store recording durations."""

import sqlalchemy as sa

from alembic import op

revision = 'b5131037'
down_revision = 'b5131036'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column('chats', sa.Column('last_deletion', sa.Integer(), server_default='0', nullable=False))
    op.add_column('messages', sa.Column('deleted_at', sa.DateTime(timezone=True)))
    op.add_column('messages', sa.Column('deletion_sequence', sa.Integer()))
    op.create_index('ix_messages_chat_deletion', 'messages', ['chat_id', 'deletion_sequence'])
    op.add_column('files', sa.Column('voice_duration_seconds', sa.Integer()))


def downgrade():
    if op.get_bind().scalar(sa.text('SELECT 1 FROM messages WHERE deleted_at IS NOT NULL LIMIT 1')):
        raise RuntimeError('This downgrade would expose messages in the administrator’s archive.')
    op.drop_column('files', 'voice_duration_seconds')
    op.drop_index('ix_messages_chat_deletion', 'messages')
    op.drop_column('messages', 'deletion_sequence')
    op.drop_column('messages', 'deleted_at')
    op.drop_column('chats', 'last_deletion')
