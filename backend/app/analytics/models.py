"""Confirmed position decisions and immutable, permission-scoped analytics snapshots."""

from datetime import date, datetime
from typing import Any

from sqlalchemy import JSON, Date, DateTime, ForeignKey, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.core.db import Entity


class PositionOutcome(Entity):
    __tablename__ = "analytics_position_outcomes"
    item_id: Mapped[str] = mapped_column(ForeignKey("request_items.id"), unique=True)
    item_revision: Mapped[int]
    status: Mapped[str] = mapped_column(String(20))
    primary_reason: Mapped[str | None] = mapped_column(String(80))
    additional_reasons: Mapped[list[str]] = mapped_column(JSON, default=list)
    comment: Mapped[str] = mapped_column(Text, default="")
    author_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    decided_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class ProcurementReport(Entity):
    __tablename__ = "analytics_procurement_reports"
    __table_args__ = (UniqueConstraint("owner_id", "schedule_key"),)
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    date_from: Mapped[date] = mapped_column(Date)
    date_to: Mapped[date] = mapped_column(Date)
    schedule_key: Mapped[str | None] = mapped_column(String(30))
    methodology: Mapped[str] = mapped_column(String(30))
    filters: Mapped[dict[str, Any]] = mapped_column(JSON)
    snapshot: Mapped[dict[str, Any]] = mapped_column(JSON)
    access: Mapped[dict[str, list[str]]] = mapped_column(JSON)
