"""Add the Electronic Access product group."""

import sqlalchemy as sa

from alembic import op

revision = "b5131042"
down_revision = "b5131041"
branch_labels = None
depends_on = None

GROUP_ID = 'eaa00ede-cccb-4fe9-8913-0c8b3fbfd764'


def upgrade():
    op.get_bind().execute(sa.text("""
        INSERT INTO product_groups (id, name, slug, internal_code, active, created_at, version)
        SELECT :id, 'Электронный доступ', 'electronic_access',
               COALESCE((SELECT MAX(internal_code) FROM product_groups), 0) + 1, TRUE, CURRENT_TIMESTAMP, 1
        WHERE NOT EXISTS (SELECT 1 FROM product_groups WHERE slug = 'electronic_access')
    """), {'id': GROUP_ID})
    op.get_bind().execute(sa.text("UPDATE product_groups SET active = TRUE WHERE id = :id AND NOT active"), {"id": GROUP_ID})


def downgrade() -> None:
    op.get_bind().execute(sa.text("UPDATE product_groups SET active = FALSE WHERE id = :id"), {"id": GROUP_ID})
