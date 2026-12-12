"""Private mail settings and the delivery history of client proposals."""

from sqlalchemy import JSON, ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.core.db import Entity


class PersonalMailbox(Entity):
    __tablename__ = "personal_mailboxes"

    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), unique=True)
    email: Mapped[str] = mapped_column(String(254))
    smtp_host: Mapped[str] = mapped_column(String(253))
    smtp_port: Mapped[int] = mapped_column(Integer)
    credential: Mapped[str] = mapped_column(Text, info={"internal": True})


class ProposalMailTemplate(Entity):
    __tablename__ = "proposal_mail_templates"
    __table_args__ = (UniqueConstraint("user_id", "recipient_key"),)

    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    # Typed company/contact key because each mailbox owner keeps both templates independently.
    recipient_key: Mapped[str] = mapped_column(String(45))
    body: Mapped[str] = mapped_column(Text)


class ProposalEmail(Entity):
    __tablename__ = "proposal_emails"

    document_id: Mapped[str] = mapped_column(ForeignKey("commercial_documents.id"), index=True)
    author_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    mailbox_id: Mapped[str | None] = mapped_column(ForeignKey("personal_mailboxes.id", ondelete="SET NULL"))
    job_id: Mapped[str] = mapped_column(ForeignKey("outbox_events.id"), unique=True)
    client_id: Mapped[str] = mapped_column(ForeignKey("counterparties.id"))
    contact_id: Mapped[str | None] = mapped_column(ForeignKey("contacts.id"))
    sender: Mapped[str] = mapped_column(String(254))
    to: Mapped[str] = mapped_column(String(254))
    subject: Mapped[str] = mapped_column(String(250))
    body: Mapped[str] = mapped_column(Text)
    certificate_ids: Mapped[list[str]] = mapped_column(JSON, default=list)
