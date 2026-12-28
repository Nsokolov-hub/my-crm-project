from pathlib import Path
from runpy import run_path

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations


def test_restores_imported_group_without_overwriting_explicit_selection():
    upgrade = run_path(str(Path(__file__).parents[2] / 'alembic/versions/b5131049_restore_rfq_groups.py'))['upgrade']
    engine = sa.create_engine('sqlite://')
    metadata = sa.MetaData()
    items = sa.Table(
        'request_items', metadata,
        sa.Column('id', sa.String, primary_key=True),
        sa.Column('version', sa.Integer, default=1),
        sa.Column('archived', sa.Boolean, default=False),
        sa.Column('quote_only', sa.Boolean, default=False),
        sa.Column('rfq_group', sa.String),
        sa.Column('source_columns', sa.JSON),
        sa.Column('source_values', sa.JSON),
        sa.Column('source_format', sa.JSON),
    )
    metadata.create_all(engine)
    with engine.begin() as db:
        for identifier, group, source_format, columns, values in (
            ('old', None, {'row_number': 4}, ['Группа', 'Name'], ['Синтез', 'A']),
            ('explicit', 'Выбрана вручную', {}, ['Группа'], ['Синтез']),
            ('cleared', None, {'rfq_group_column': 'Группа'}, ['Группа'], ['Синтез']),
            ('ambiguous', None, {}, ['Группа', 'Group'], ['A', 'B']),
        ):
            db.execute(items.insert().values(id=identifier, rfq_group=group, source_format=source_format,
                                              source_columns=columns, source_values=values))
        with Operations.context(MigrationContext.configure(db)):
            upgrade()
        rows = {row['id']: row for row in db.execute(sa.select(items)).mappings()}
        assert rows['old']['rfq_group'] == 'Синтез'
        assert rows['old']['source_format'] == {'row_number': 4, 'rfq_group_column': 'Группа'}
        assert rows['old']['version'] == 2
        assert rows['explicit']['rfq_group'] == 'Выбрана вручную'
        assert rows['cleared']['rfq_group'] is None
        assert rows['ambiguous']['rfq_group'] is None
