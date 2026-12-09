"""Add equipment product group with 0% duty and 72 800 RUB fixed customs fee."""

import copy
from datetime import date, datetime, timezone
from uuid import uuid4

import sqlalchemy as sa

from alembic import op

revision = "b5131038"
down_revision = "b5131037"
branch_labels = None
depends_on = None


def upgrade():
    connection = op.get_bind()
    now = datetime.now(timezone.utc)
    today = date.today()
    groups = sa.table(
        "product_groups",
        sa.column("id", sa.String(36)),
        sa.column("name", sa.String(150)),
        sa.column("slug", sa.String(80)),
        sa.column("internal_code", sa.Integer()),
        sa.column("active", sa.Boolean()),
        sa.column("created_at", sa.DateTime(timezone=True)),
        sa.column("version", sa.Integer()),
    )
    existing = connection.scalar(sa.select(groups.c.id).where(groups.c.slug == "equipment"))
    if not existing:
        max_code = connection.scalar(sa.select(sa.func.max(groups.c.internal_code))) or 0
        connection.execute(
            groups.insert().values(
                id=str(uuid4()),
                name="Оборудование",
                slug="equipment",
                internal_code=int(max_code) + 1,
                active=True,
                version=1,
                created_at=now,
            )
        )

    profiles = sa.table(
        "calculation_profiles",
        sa.column("id", sa.String(36)),
        sa.column("name", sa.String(200)),
        sa.column("previous_id", sa.String(36)),
        sa.column("status", sa.String(30)),
        sa.column("effective_from", sa.Date()),
        sa.column("effective_until", sa.Date()),
        sa.column("definition", sa.JSON()),
        sa.column("reason", sa.Text()),
        sa.column("author_id", sa.String(36)),
        sa.column("created_at", sa.DateTime(timezone=True)),
        sa.column("version", sa.Integer()),
    )
    waves = sa.table(
        "waves",
        sa.column("id", sa.String(36)),
        sa.column("budget_profile_id", sa.String(36)),
    )
    published = list(
        connection.execute(sa.select(profiles).where(profiles.c.status == "published")).mappings()
    )
    for row in published:
        definition = copy.deepcopy(row["definition"] or {})
        if definition.get("methodology") != "itemized_v2":
            continue
        rules = list(definition.get("customs_rules") or [])
        overrides = list(definition.get("customs_fee_overrides") or [])
        changed = False
        if not any(rule.get("product_group_slug") == "equipment" for rule in rules):
            rules.append({"product_group_slug": "equipment", "type": "NONE", "value": "0"})
            definition["customs_rules"] = rules
            changed = True
        if not any(fee.get("product_group_slug") == "equipment" for fee in overrides):
            overrides.append({"product_group_slug": "equipment", "amount": "72800"})
            definition["customs_fee_overrides"] = overrides
            changed = True
        if not changed:
            continue
        new_id = str(uuid4())
        connection.execute(
            profiles.update()
            .where(profiles.c.id == row["id"])
            .values(status="archived", effective_until=today, version=int(row["version"]) + 1)
        )
        connection.execute(
            profiles.insert().values(
                id=new_id,
                name=row["name"],
                previous_id=row["id"],
                status="published",
                effective_from=row["effective_from"],
                effective_until=row["effective_until"],
                definition=definition,
                reason="Добавлена товарная группа Оборудование (пошлина 0 %, сбор 72 800 ₽)",
                author_id=row["author_id"],
                created_at=now,
                version=1,
            )
        )
        connection.execute(
            waves.update().where(waves.c.budget_profile_id == row["id"]).values(budget_profile_id=new_id)
        )


def downgrade():
    connection = op.get_bind()
    groups = sa.table("product_groups", sa.column("slug", sa.String(80)), sa.column("active", sa.Boolean()))
    connection.execute(groups.update().where(groups.c.slug == "equipment").values(active=False))
