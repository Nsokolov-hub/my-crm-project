"""Add spam blacklist registry, counterparty blacklist flags, and 'Не отвечают' loss reason."""

from datetime import datetime, timezone
from uuid import uuid4

import sqlalchemy as sa

from alembic import op

revision = 'b5131045'
down_revision = 'b5131044'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        'site_requests',
        sa.Column('blacklisted', sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.create_index('ix_site_requests_blacklisted', 'site_requests', ['blacklisted'])

    op.add_column(
        'counterparties',
        sa.Column('blacklisted', sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.add_column('counterparties', sa.Column('blacklist_reason', sa.Text(), nullable=True))
    op.create_index('ix_counterparties_blacklisted', 'counterparties', ['blacklisted'])

    op.create_table(
        'blacklist_entries',
        sa.Column('id', sa.String(36), primary_key=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('version', sa.Integer(), nullable=False),
        sa.Column('kind', sa.String(20), nullable=False),
        sa.Column('value', sa.String(254), nullable=False),
        sa.Column('normalized_value', sa.String(254), nullable=False),
        sa.Column('reason', sa.Text(), nullable=False),
        sa.Column('active', sa.Boolean(), server_default=sa.true(), nullable=False),
        sa.Column('author_id', sa.String(36), sa.ForeignKey('users.id'), nullable=False),
        sa.Column('source_site_request_id', sa.String(36), sa.ForeignKey('site_requests.id'), nullable=True),
        sa.Column('source_counterparty_id', sa.String(36), sa.ForeignKey('counterparties.id'), nullable=True),
        sa.Column('hits_count', sa.Integer(), server_default='0', nullable=False),
        sa.Column('last_hit_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('removed_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('removed_by_id', sa.String(36), sa.ForeignKey('users.id'), nullable=True),
        sa.Column('remove_reason', sa.Text(), nullable=True),
        sa.CheckConstraint(
            "kind IN ('email', 'phone', 'contact_name', 'company', 'inn', 'phrase')",
            name='ck_blacklist_entries_kind',
        ),
    )
    op.create_index('ix_blacklist_entries_kind', 'blacklist_entries', ['kind'])
    op.create_index('ix_blacklist_entries_normalized_value', 'blacklist_entries', ['normalized_value'])
    op.create_index('ix_blacklist_entries_active', 'blacklist_entries', ['active'])
    op.create_index('ix_blacklist_entries_author_id', 'blacklist_entries', ['author_id'])
    op.create_index(
        'ix_blacklist_entries_source_site_request_id',
        'blacklist_entries',
        ['source_site_request_id'],
    )
    op.create_index(
        'ix_blacklist_entries_source_counterparty_id',
        'blacklist_entries',
        ['source_counterparty_id'],
    )

    db = op.get_bind()
    settings = sa.table(
        'app_settings',
        sa.column('id'),
        sa.column('key'),
        sa.column('author_id'),
        sa.column('previous_id'),
        sa.column('value', sa.JSON),
        sa.column('version', sa.Integer),
        sa.column('status'),
        sa.column('effective_from', sa.Date),
        sa.column('effective_until', sa.Date),
        sa.column('created_at', sa.DateTime(timezone=True)),
        sa.column('reason'),
    )
    now = datetime.now(timezone.utc)
    for row in db.execute(
        sa.select(settings).where(settings.c.key == 'loss_reasons', settings.c.status == 'published')
    ).mappings():
        value = row['value'] or {}
        reasons = value.get('reasons', [])
        existing = {reason.strip().casefold() for reason in reasons if isinstance(reason, str)}
        if 'не отвечают' in existing:
            continue
        db.execute(
            settings.update()
            .where(settings.c.id == row['id'])
            .values(status='archived', effective_until=now.date())
        )
        db.execute(
            settings.insert().values(
                id=str(uuid4()),
                key=row['key'],
                author_id=row['author_id'],
                previous_id=row['id'],
                value={**value, 'reasons': [*reasons, 'Не отвечают']},
                version=row['version'] + 1,
                status='published',
                effective_from=now.date(),
                created_at=now,
                reason='Добавлена причина закрытия «Не отвечают»',
            )
        )


def downgrade() -> None:
    op.drop_table('blacklist_entries')
    op.drop_index('ix_counterparties_blacklisted', table_name='counterparties')
    op.drop_column('counterparties', 'blacklist_reason')
    op.drop_column('counterparties', 'blacklisted')
    op.drop_index('ix_site_requests_blacklisted', table_name='site_requests')
    op.drop_column('site_requests', 'blacklisted')
