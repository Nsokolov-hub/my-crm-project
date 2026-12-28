"""Private customs dossiers and ordered, independently reviewable product rows."""

from datetime import datetime
from typing import Any

from sqlalchemy import JSON, DateTime, ForeignKey, Index, Integer, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.core.db import Entity


class CustomsBatch(Entity):
    __tablename__ = 'customs_batches'

    owner_id: Mapped[str] = mapped_column(ForeignKey('users.id'), index=True)
    title: Mapped[str] = mapped_column(String(250))
    origin: Mapped[dict[str, Any]] = mapped_column(JSON)
    request_ids: Mapped[list[str]] = mapped_column(JSON, default=list)
    columns: Mapped[list[str]] = mapped_column(JSON)
    stage: Mapped[str] = mapped_column(String(20), default='draft')
    import_status: Mapped[str] = mapped_column(String(20), default='completed')
    import_error: Mapped[str | None] = mapped_column(String(500))
    import_available_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    import_attempts: Mapped[int] = mapped_column(Integer, default=0)
    # Original file is private to the dossier, and scanned before parsing.
    source_file: Mapped[dict[str, Any] | None] = mapped_column(JSON)


class CustomsRow(Entity):
    __tablename__ = 'customs_rows'
    __table_args__ = (
        UniqueConstraint('batch_id', 'position'),
        Index('ix_customs_row_queue', 'check_status', 'available_at'),
    )

    batch_id: Mapped[str] = mapped_column(ForeignKey('customs_batches.id', ondelete='CASCADE'), index=True)
    position: Mapped[int] = mapped_column(Integer)
    original: Mapped[dict[str, Any]] = mapped_column(JSON)
    fields: Mapped[dict[str, str]] = mapped_column(JSON)
    sources: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    suggestions: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    issues: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    history: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    check_status: Mapped[str] = mapped_column(String(20), default='idle')
    available_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    review_status: Mapped[str] = mapped_column(String(20), default='draft')
    reviewer_id: Mapped[str | None] = mapped_column(ForeignKey('users.id'))
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    resolution: Mapped[str | None] = mapped_column(String(2000))
    external_search: Mapped[bool] = mapped_column(default=False)
