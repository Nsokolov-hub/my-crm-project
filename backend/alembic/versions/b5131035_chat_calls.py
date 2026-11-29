"""Short-lived signaling for one-to-one audio calls in direct CRM chats."""

import sqlalchemy as sa

from alembic import op

revision = 'b5131035'
down_revision = 'b5131034'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'chat_calls',
        sa.Column('id', sa.String(36), primary_key=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('version', sa.Integer(), nullable=False),
        sa.Column('chat_id', sa.String(36), sa.ForeignKey('chats.id'), nullable=False),
        sa.Column('caller_id', sa.String(36), sa.ForeignKey('users.id'), nullable=False),
        sa.Column('callee_id', sa.String(36), sa.ForeignKey('users.id'), nullable=False),
        sa.Column('caller_device_id', sa.String(36), nullable=False),
        sa.Column('callee_device_id', sa.String(36)),
        sa.Column('start_key', sa.String(36)),
        sa.Column('status', sa.String(16), nullable=False),
        sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('caller_seen_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('callee_seen_at', sa.DateTime(timezone=True)),
        sa.Column('finished_at', sa.DateTime(timezone=True)),
        sa.Column('last_sequence', sa.Integer(), nullable=False),
        sa.CheckConstraint('caller_id <> callee_id'),
        sa.CheckConstraint("status IN ('ringing','accepted','ended','declined','cancelled','missed','failed')"),
        sa.UniqueConstraint('caller_id', 'start_key'),
    )
    for field in ('caller_id', 'callee_id', 'expires_at', 'finished_at'):
        op.create_index(f'ix_chat_calls_{field}', 'chat_calls', [field])

    op.create_table(
        'chat_call_signals',
        sa.Column('id', sa.String(36), primary_key=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('version', sa.Integer(), nullable=False),
        sa.Column('call_id', sa.String(36), sa.ForeignKey('chat_calls.id', ondelete='CASCADE'), nullable=False),
        sa.Column('author_id', sa.String(36), sa.ForeignKey('users.id'), nullable=False),
        sa.Column('signal_key', sa.String(36), nullable=False),
        sa.Column('sequence', sa.Integer(), nullable=False),
        sa.Column('kind', sa.String(8), nullable=False),
        sa.Column('data', sa.JSON(), nullable=False),
        sa.CheckConstraint("kind IN ('offer','answer','ice')"),
        sa.UniqueConstraint('call_id', 'sequence'),
        sa.UniqueConstraint('call_id', 'author_id', 'signal_key'),
    )


def downgrade():
    op.drop_table('chat_call_signals')
    op.drop_table('chat_calls')
