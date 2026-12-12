"""Store request mailing groups and add standard reasons for closing a request."""

from datetime import datetime, timezone
from uuid import uuid4

import sqlalchemy as sa

from alembic import op

revision = "b5131039"
down_revision = "b5131038"
branch_labels = None
depends_on = None

REASONS = ("Нет квот", "Долгий ответ", "price_too_high", "Не соответствует запросу")
GROUP_HEADERS = {"группа отправки запроса", "группа отправки", "группа запроса", "группа рассылки",
                 "rfq group", "rfq_group"}


def group_column(columns):
    return next((column for column in columns or [] if " ".join(column.casefold().split()) in GROUP_HEADERS), None)


def upgrade():
    op.add_column("request_items", sa.Column("rfq_group", sa.String(100), nullable=True))
    db = op.get_bind()
    request_items = sa.table(
        "request_items", sa.column("id"), sa.column("source_columns", sa.JSON), sa.column("source_values", sa.JSON),
        sa.column("source_format", sa.JSON), sa.column("rfq_group", sa.String(100)),
    )
    for row in db.execute(sa.select(request_items)).mappings():
        column = group_column(row["source_columns"])
        if not column:
            continue
        values = row["source_values"] or []
        index = row["source_columns"].index(column)
        name = str(values[index]).strip() if index < len(values) and values[index] is not None else ""
        db.execute(request_items.update().where(request_items.c.id == row["id"]).values(
            rfq_group=name if 0 < len(name) <= 100 else None,
            source_format={**(row["source_format"] or {}), "rfq_group_column": column},
        ))

    imports = sa.table("table_imports", sa.column("id"), sa.column("kind"), sa.column("status"),
                       sa.column("columns", sa.JSON), sa.column("mapping", sa.JSON))
    previous_imports = sa.select(imports).where(imports.c.kind == "items", imports.c.status == "completed")
    for row in db.execute(previous_imports).mappings():
        column = group_column(row["columns"])
        if column and column not in (row["mapping"] or {}).values():
            db.execute(imports.update().where(imports.c.id == row["id"]).values(
                mapping={**(row["mapping"] or {}), "rfq_group": column},
            ))

    settings = sa.table(
        "app_settings", sa.column("id"), sa.column("key"), sa.column("author_id"), sa.column("previous_id"),
        sa.column("value", sa.JSON), sa.column("version", sa.Integer), sa.column("status"),
        sa.column("effective_from", sa.Date), sa.column("effective_until", sa.Date),
        sa.column("created_at", sa.DateTime(timezone=True)), sa.column("reason"),
    )
    query = sa.select(settings).where(settings.c.key == "loss_reasons", settings.c.status == "published")
    now = datetime.now(timezone.utc)
    for row in db.execute(query).mappings():
        value = row["value"] or {}
        reasons = value.get("reasons", [])
        existing = {reason.strip().casefold() for reason in reasons if isinstance(reason, str)}
        if "высокая цена" in existing:
            existing.add("price_too_high")
        added = [reason for reason in REASONS if reason.casefold() not in existing]
        if not added:
            continue
        db.execute(settings.update().where(settings.c.id == row["id"]).values(
            status="archived", effective_until=now.date(),
        ))
        db.execute(settings.insert().values(
            id=str(uuid4()), key=row["key"], author_id=row["author_id"], previous_id=row["id"],
            value={**value, "reasons": [*reasons, *added]}, version=row["version"] + 1,
            status="published", effective_from=now.date(), created_at=now,
            reason="Добавлены стандартные причины закрытия заявки",
        ))


def downgrade():
    op.drop_column("request_items", "rfq_group")
