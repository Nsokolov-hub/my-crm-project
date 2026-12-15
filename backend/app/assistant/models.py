from datetime import datetime
from typing import Any

from sqlalchemy import JSON, CheckConstraint, DateTime, ForeignKey, Index, Integer, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.core.db import Entity


class QuoteAnalysis(Entity):
    __tablename__ = 'ai_quote_analyses'

    request_id: Mapped[str] = mapped_column(ForeignKey('requests.id'), index=True)
    author_id: Mapped[str] = mapped_column(ForeignKey('users.id'))
    supplier_id: Mapped[str | None] = mapped_column(ForeignKey('counterparties.id'))


class QuoteAnalysisFile(Entity):
    __tablename__ = 'ai_quote_analysis_files'
    __table_args__ = (
        CheckConstraint("status IN ('queued','processing','completed','failed')"),
        UniqueConstraint('analysis_id', 'file_id'),
        Index('ix_ai_quote_analysis_files_queue', 'status', 'available_at'),
    )

    analysis_id: Mapped[str] = mapped_column(ForeignKey('ai_quote_analyses.id'), index=True)
    file_id: Mapped[str] = mapped_column(ForeignKey('files.id'))
    status: Mapped[str] = mapped_column(String(16), default='queued')
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    available_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    error: Mapped[str | None] = mapped_column(String(320))
    result: Mapped[dict[str, Any] | None] = mapped_column(JSON(none_as_null=True))
