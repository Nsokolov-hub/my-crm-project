from datetime import datetime
from typing import Any

from sqlalchemy import (
    JSON,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.core.db import Base, Entity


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
    review: Mapped[dict[str, Any] | None] = mapped_column(JSON(none_as_null=True))
    result: Mapped[dict[str, Any] | None] = mapped_column(JSON(none_as_null=True))


class AssistantTurn(Entity):
    __tablename__ = 'assistant_turns'
    __table_args__ = (Index('ix_assistant_turns_owner', 'owner_id', 'context_key', 'created_at'),)

    owner_id: Mapped[str] = mapped_column(ForeignKey('users.id'))
    context_key: Mapped[str] = mapped_column(String(64))
    thread_id: Mapped[str] = mapped_column(String(36), index=True)
    encrypted: Mapped[str] = mapped_column()


class QuoteTransportValue(Base):
    __tablename__ = 'quote_transport_values'

    kind: Mapped[str] = mapped_column(String(32), primary_key=True)
    value: Mapped[str] = mapped_column(String(80), primary_key=True)


class AssistantDocument(Entity):
    __tablename__ = 'assistant_documents'
    __table_args__ = (
        CheckConstraint("status IN ('queued','processing','ready','failed','rejected','removed')"),
        Index('ix_assistant_documents_thread', 'owner_id', 'context_key', 'thread_id'),
        Index('ix_assistant_documents_queue', 'status', 'available_at'),
    )

    owner_id: Mapped[str] = mapped_column(ForeignKey('users.id'))
    context_key: Mapped[str] = mapped_column(String(64))
    context_ref: Mapped[dict[str, Any]] = mapped_column(JSON)
    thread_id: Mapped[str] = mapped_column(String(36))
    name: Mapped[str] = mapped_column(String(250))
    media_type: Mapped[str] = mapped_column(String(100))
    size: Mapped[int]
    sha256: Mapped[str] = mapped_column(String(64))
    storage_key: Mapped[str] = mapped_column(String(200), unique=True)
    status: Mapped[str] = mapped_column(String(16), default='queued')
    attempts: Mapped[int] = mapped_column(default=0)
    available_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    error: Mapped[str | None] = mapped_column(String(320))
    processed_fragments: Mapped[int] = mapped_column(default=0)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    encrypted_fragments: Mapped[str | None] = mapped_column(Text, deferred=True)
    encrypted_search_index: Mapped[str | None] = mapped_column(Text, deferred=True)
    search_index_version: Mapped[int | None]
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    published_by: Mapped[str | None] = mapped_column(ForeignKey('users.id'))
    category: Mapped[str | None] = mapped_column(String(40))
    supersedes_id: Mapped[str | None] = mapped_column(ForeignKey('assistant_documents.id'))
    outdated: Mapped[bool] = mapped_column(default=False)
