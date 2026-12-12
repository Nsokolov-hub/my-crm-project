from datetime import datetime

from sqlalchemy import (
    JSON,
    Boolean,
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

from app.core.db import Entity


class Chat(Entity):
    __tablename__ = 'chats'
    __table_args__ = (
        CheckConstraint("kind IN ('direct','group','request','wave')"),
        CheckConstraint("(kind = 'request' AND request_id IS NOT NULL AND wave_id IS NULL) OR "
                        "(kind = 'wave' AND wave_id IS NOT NULL AND request_id IS NULL) OR "
                        "(kind IN ('direct','group') AND request_id IS NULL AND wave_id IS NULL)"),
    )
    title: Mapped[str] = mapped_column(String(250))
    description: Mapped[str] = mapped_column(Text, default='')
    kind: Mapped[str] = mapped_column(String(20))
    owner_id: Mapped[str] = mapped_column(ForeignKey('users.id'), index=True)
    request_id: Mapped[str | None] = mapped_column(ForeignKey('requests.id'), index=True)
    wave_id: Mapped[str | None] = mapped_column(ForeignKey('waves.id'), index=True)
    direct_key: Mapped[str | None] = mapped_column(String(80), unique=True)
    last_sequence: Mapped[int] = mapped_column(Integer, default=0)
    last_deletion: Mapped[int] = mapped_column(Integer, default=0, server_default='0', info={'internal': True})


class ChatMember(Entity):
    __tablename__ = 'chat_members'
    __table_args__ = (UniqueConstraint('chat_id', 'user_id'), CheckConstraint('read_sequence >= 0'))
    chat_id: Mapped[str] = mapped_column(ForeignKey('chats.id'), index=True)
    user_id: Mapped[str] = mapped_column(ForeignKey('users.id'), index=True)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    read_sequence: Mapped[int] = mapped_column(Integer, default=0)
    removed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Message(Entity):
    __tablename__ = 'messages'
    __table_args__ = (
        UniqueConstraint('chat_id', 'sequence'),
        CheckConstraint('sequence > 0'),
        Index('ix_messages_chat_deletion', 'chat_id', 'deletion_sequence'),
    )
    chat_id: Mapped[str] = mapped_column(ForeignKey('chats.id'), index=True)
    author_id: Mapped[str] = mapped_column(ForeignKey('users.id'), index=True)
    sequence: Mapped[int] = mapped_column(Integer)
    content: Mapped[str] = mapped_column(Text)
    mention_ids: Mapped[list] = mapped_column(JSON, default=list)
    document_refs: Mapped[list] = mapped_column(JSON, default=list)
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    deletion_sequence: Mapped[int | None] = mapped_column(Integer, info={'internal': True})


class FileRecord(Entity):
    __tablename__ = 'files'
    __table_args__ = (
        CheckConstraint('size > 0'),
        CheckConstraint("classification IN ('general','purchase','calculation','reward','profit')"),
        CheckConstraint("status IN ('quarantined','clean','infected','scan_failed')"),
        CheckConstraint('(CASE WHEN request_id IS NULL THEN 0 ELSE 1 END + '
                        'CASE WHEN client_id IS NULL THEN 0 ELSE 1 END + '
                        'CASE WHEN chat_id IS NULL THEN 0 ELSE 1 END + '
                        'CASE WHEN wave_id IS NULL THEN 0 ELSE 1 END + '
                        'CASE WHEN quote_id IS NULL THEN 0 ELSE 1 END + '
                        'CASE WHEN calculation_id IS NULL THEN 0 ELSE 1 END + '
                        'CASE WHEN document_id IS NULL THEN 0 ELSE 1 END + '
                        'CASE WHEN calendar_entry_id IS NULL THEN 0 ELSE 1 END + '
                        'CASE WHEN site_request_id IS NULL THEN 0 ELSE 1 END + '
                        'CASE WHEN certificate_article_key IS NULL THEN 0 ELSE 1 END) = 1',
                        name='ck_files_one_owner'),
        CheckConstraint(
            "(certificate_article IS NULL AND certificate_article_key IS NULL) OR "
            "(certificate_article IS NOT NULL AND certificate_article_key IS NOT NULL "
            "AND classification = 'general' AND media_type = 'application/pdf')",
            name='ck_files_certificate',
        ),
        UniqueConstraint('certificate_article_key', 'sha256', name='uq_files_certificate_content'),
    )
    name: Mapped[str] = mapped_column(String(250))
    media_type: Mapped[str] = mapped_column(String(100))
    voice_duration_seconds: Mapped[int | None] = mapped_column(Integer)
    size: Mapped[int] = mapped_column(Integer)
    sha256: Mapped[str] = mapped_column(String(64), index=True)
    storage_key: Mapped[str] = mapped_column(String(200), unique=True)
    author_id: Mapped[str] = mapped_column(ForeignKey('users.id'))
    classification: Mapped[str] = mapped_column(String(30), default='general')
    status: Mapped[str] = mapped_column(String(30), default='quarantined', index=True)
    scan_result: Mapped[str | None] = mapped_column(String(100))
    scanned_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    request_id: Mapped[str | None] = mapped_column(ForeignKey('requests.id'), index=True)
    client_id: Mapped[str | None] = mapped_column(ForeignKey('counterparties.id'), index=True)
    chat_id: Mapped[str | None] = mapped_column(ForeignKey('chats.id'), index=True)
    wave_id: Mapped[str | None] = mapped_column(ForeignKey('waves.id'), index=True)
    quote_id: Mapped[str | None] = mapped_column(ForeignKey('quotes.id'), index=True)
    calculation_id: Mapped[str | None] = mapped_column(ForeignKey('calculations.id'), index=True)
    document_id: Mapped[str | None] = mapped_column(ForeignKey('commercial_documents.id'), index=True)
    calendar_entry_id: Mapped[str | None] = mapped_column(ForeignKey('calendar_entries.id'), index=True)
    # Attachments a customer sent with a site request (app.integrations.site_requests).
    site_request_id: Mapped[str | None] = mapped_column(ForeignKey('site_requests.id'), index=True)
    certificate_article: Mapped[str | None] = mapped_column(String(150), info={'internal': True})
    certificate_article_key: Mapped[str | None] = mapped_column(Text, info={'internal': True})


class MessageFile(Entity):
    __tablename__ = 'message_files'
    __table_args__ = (UniqueConstraint('message_id', 'file_id'),)
    message_id: Mapped[str] = mapped_column(ForeignKey('messages.id'), index=True)
    file_id: Mapped[str] = mapped_column(ForeignKey('files.id'), index=True)


class ChatCall(Entity):
    __tablename__ = 'chat_calls'
    __table_args__ = (
        CheckConstraint('caller_id <> callee_id'),
        CheckConstraint("status IN ('ringing','accepted','ended','declined','cancelled','missed','failed')"),
        UniqueConstraint('caller_id', 'start_key'),
    )

    chat_id: Mapped[str] = mapped_column(ForeignKey('chats.id'))
    caller_id: Mapped[str] = mapped_column(ForeignKey('users.id'), index=True)
    callee_id: Mapped[str] = mapped_column(ForeignKey('users.id'), index=True)
    caller_device_id: Mapped[str] = mapped_column(String(36))
    callee_device_id: Mapped[str | None] = mapped_column(String(36))
    start_key: Mapped[str | None] = mapped_column(String(36))
    status: Mapped[str] = mapped_column(String(16))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    caller_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    callee_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    last_sequence: Mapped[int] = mapped_column(Integer, default=0)


class ChatCallSignal(Entity):
    __tablename__ = 'chat_call_signals'
    __table_args__ = (
        CheckConstraint("kind IN ('offer','answer','ice')"),
        UniqueConstraint('call_id', 'sequence'),
        UniqueConstraint('call_id', 'author_id', 'signal_key'),
    )

    call_id: Mapped[str] = mapped_column(ForeignKey('chat_calls.id', ondelete='CASCADE'))
    author_id: Mapped[str] = mapped_column(ForeignKey('users.id'))
    signal_key: Mapped[str] = mapped_column(String(36))
    sequence: Mapped[int] = mapped_column(Integer)
    kind: Mapped[str] = mapped_column(String(8))
    data: Mapped[dict] = mapped_column(JSON)
