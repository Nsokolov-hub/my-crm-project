"""CAS restrictions, scoped decisions and private assistant turns."""

import sqlalchemy as sa

from alembic import op

revision = 'b5131046'
down_revision = 'b5131045'
branch_labels = None
depends_on = None


def entity():
    return (
        sa.Column('id', sa.String(36), primary_key=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('version', sa.Integer(), nullable=False),
    )


def upgrade() -> None:
    op.create_table('restricted_substances', *entity(),
                    sa.Column('cas', sa.String(12), nullable=False, unique=True),
                    sa.Column('name', sa.String(400), nullable=False),
                    sa.Column('formula', sa.String(250), nullable=False),
                    sa.Column('synonyms', sa.Text(), nullable=False),
                    sa.Column('comment', sa.Text(), nullable=False))
    op.create_table('restriction_decisions', *entity(),
                    sa.Column('request_id', sa.String(36), sa.ForeignKey('requests.id'), nullable=False, unique=True),
                    sa.Column('reviewer_id', sa.String(36), sa.ForeignKey('users.id'), nullable=False),
                    sa.Column('decided_at', sa.DateTime(timezone=True), nullable=False),
                    sa.Column('positions', sa.JSON(), nullable=False))
    op.create_table('assistant_turns', *entity(),
                    sa.Column('owner_id', sa.String(36), sa.ForeignKey('users.id'), nullable=False),
                    sa.Column('context_key', sa.String(64), nullable=False),
                    sa.Column('thread_id', sa.String(36), nullable=False),
                    sa.Column('encrypted', sa.String(), nullable=False))
    op.create_index('ix_assistant_turns_owner', 'assistant_turns', ['owner_id', 'context_key', 'created_at'])
    op.create_index('ix_assistant_turns_thread_id', 'assistant_turns', ['thread_id'])


def downgrade() -> None:
    for name in ('assistant_turns', 'restriction_decisions', 'restricted_substances'):
        op.drop_table(name)
