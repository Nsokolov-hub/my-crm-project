"""Restore the shipping groups from original request spreadsheets."""
import sqlalchemy as sa

from alembic import op

revision = 'b5131049'
down_revision = 'b5131048'
branch_labels = None
depends_on = None

GROUP_HEADERS = {
    'группа отправки запроса', 'группа отправки', 'группа запроса',
    'группа рассылки', 'rfq group', 'rfq_group', 'группа', 'group',
}


def upgrade() -> None:
    items = sa.table(
        'request_items',
        sa.column('id', sa.String),
        sa.column('version', sa.Integer),
        sa.column('archived', sa.Boolean),
        sa.column('quote_only', sa.Boolean),
        sa.column('rfq_group', sa.String),
        sa.column('source_columns', sa.JSON),
        sa.column('source_values', sa.JSON),
        sa.column('source_format', sa.JSON),
    )
    db = op.get_bind()
    rows = db.execute(sa.select(items).where(
        items.c.rfq_group.is_(None), items.c.archived.is_(False), items.c.quote_only.is_(False)
    )).mappings().all()
    for row in rows:
        metadata = dict(row['source_format'] or {})
        if 'rfq_group_column' in metadata:
            continue
        columns, values = row['source_columns'] or [], row['source_values'] or []
        candidates = [
            (column, str(value).strip())
            for column, value in zip(columns, values)
            if ' '.join(column.casefold().split()) in GROUP_HEADERS and value is not None
            and 0 < len(str(value).strip()) <= 100
        ]
        if len(candidates) != 1:
            continue
        column, group = candidates[0]
        metadata['rfq_group_column'] = column
        db.execute(items.update().where(items.c.id == row['id']).values(
            rfq_group=group, source_format=metadata, version=row['version'] + 1,
        ))


def downgrade() -> None:
    # The restored groups are legitimate business values and may have been edited after upgrade.
    pass
