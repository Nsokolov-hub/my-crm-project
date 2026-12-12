"""Store catalogue certificates as checked PDF attachments owned by an article."""

import sqlalchemy as sa

from alembic import op

revision = "b5131041"
down_revision = "b5131040"
branch_labels = None
depends_on = None

OWNER_COLUMNS = ('request_id', 'client_id', 'chat_id', 'wave_id', 'quote_id', 'calculation_id',
                 'document_id', 'calendar_entry_id', 'site_request_id')


def owner_check(columns: tuple[str, ...]) -> str:
    return '(' + ' + '.join(f'CASE WHEN {column} IS NULL THEN 0 ELSE 1 END' for column in columns) + ') = 1'


def upgrade():
    with op.batch_alter_table('files') as batch:
        batch.drop_constraint('ck_files_one_owner', type_='check')
        batch.add_column(sa.Column('certificate_article', sa.String(150)))
        batch.add_column(sa.Column('certificate_article_key', sa.Text()))
        batch.create_check_constraint('ck_files_one_owner', owner_check((*OWNER_COLUMNS, 'certificate_article_key')))
        batch.create_check_constraint(
            'ck_files_certificate',
            "(certificate_article IS NULL AND certificate_article_key IS NULL) OR "
            "(certificate_article IS NOT NULL AND certificate_article_key IS NOT NULL "
            "AND classification = 'general' AND media_type = 'application/pdf')",
        )
        batch.create_unique_constraint('uq_files_certificate_content', ['certificate_article_key', 'sha256'])


def downgrade():
    if op.get_bind().scalar(sa.text('SELECT COUNT(*) FROM files WHERE certificate_article_key IS NOT NULL')):
        raise RuntimeError('Certificates exist; roll application code forward or restore a reviewed backup')
    with op.batch_alter_table('files') as batch:
        batch.drop_constraint('uq_files_certificate_content', type_='unique')
        batch.drop_constraint('ck_files_certificate', type_='check')
        batch.drop_constraint('ck_files_one_owner', type_='check')
        batch.drop_column('certificate_article_key')
        batch.drop_column('certificate_article')
        batch.create_check_constraint('ck_files_one_owner', owner_check(OWNER_COLUMNS))
