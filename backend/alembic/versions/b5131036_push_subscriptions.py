"""Store browser Web Push subscriptions per employee and device."""

import sqlalchemy as sa

from alembic import op

revision = 'b5131036'
down_revision = 'b5131035'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'push_subscriptions',
        sa.Column('id', sa.String(36), primary_key=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('version', sa.Integer(), nullable=False),
        sa.Column('user_id', sa.String(36), sa.ForeignKey('users.id', ondelete='CASCADE'), nullable=False),
        sa.Column('endpoint', sa.String(2048), nullable=False, unique=True),
        sa.Column('p256dh', sa.String(87), nullable=False),
        sa.Column('auth', sa.String(22), nullable=False),
        sa.Column('vapid_key', sa.String(87), nullable=False),
    )
    op.create_index('ix_push_subscriptions_user_id', 'push_subscriptions', ['user_id'])


def downgrade():
    op.execute("DELETE FROM outbox_events WHERE kind = 'web.push'")
    op.drop_table('push_subscriptions')
