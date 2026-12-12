"""Authenticated personal senders, recipient search and queued proposal email."""

from email.message import EmailMessage
from email.policy import SMTP
from email.utils import format_datetime
from typing import Annotated, Any
from uuid import uuid4

from fastapi import APIRouter, Header, Query
from pydantic import Field, SecretStr, field_validator
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.core.db import DB, utcnow
from app.core.errors import DomainError
from app.core.models import OutboxEvent, User
from app.core.schemas import Input
from app.core.security import Actor, check_client, check_request, cipher, client_predicate, require_permission
from app.core.service import advisory, audit, idem, lock, notify
from app.crm.common import party_root
from app.crm.models import Contact, Counterparty
from app.crm.models import Request as CRMRequest
from app.crm.text_search import search_parts

from .documents import document_file_name, record_document_delivery
from .files import read_file
from .models import CommercialDocument
from .personal_smtp import (
    COMPANY_CC,
    MAX_ATTACHMENT_BYTES,
    check_smtp_settings,
    mail_address,
    send_proposal_message,
    smtp_connection,
    smtp_hosts,
)
from .proposal_mail_models import PersonalMailbox, ProposalEmail, ProposalMailTemplate

router = APIRouter(tags=["Отправка КП по почте"])


class MailboxInput(Input):
    email: str = Field(max_length=254)
    smtp_host: str = Field(max_length=253)
    smtp_port: int = 465
    password: SecretStr = Field(min_length=1, max_length=512)


class RecipientInput(Input):
    client_id: str = Field(min_length=1, max_length=36)
    contact_id: str | None = Field(default=None, min_length=1, max_length=36)


class TemplateInput(RecipientInput):
    body: str = Field(max_length=12000)


class ProposalEmailInput(TemplateInput):
    subject: str = Field(min_length=1, max_length=250)
    certificate_ids: list[str] = Field(default_factory=list, max_length=100)

    @field_validator("subject")
    @classmethod
    def single_line(cls, value: str) -> str:
        if any(ord(char) < 32 or ord(char) == 127 for char in value):
            raise ValueError("Тема должна быть одной строкой")
        return value

    @field_validator("certificate_ids")
    @classmethod
    def distinct_ids(cls, values: list[str]) -> list[str]:
        if any(not value or len(value) > 36 for value in values) or len(set(values)) != len(values):
            raise ValueError("Проверьте список сертификатов")
        return values


def mailbox_for(db: Session, user_id: str) -> PersonalMailbox | None:
    return db.scalar(select(PersonalMailbox).where(PersonalMailbox.user_id == user_id))


def mailbox_view(box: PersonalMailbox | None) -> dict[str, Any]:
    return {
        "mailbox": {"email": box.email, "smtp_host": box.smtp_host, "smtp_port": box.smtp_port} if box else None,
        "hosts": smtp_hosts(),
    }


@router.get("/me/mailbox")
def get_mailbox(db: DB, user: Actor) -> dict[str, Any]:
    return mailbox_view(mailbox_for(db, user.id))


@router.put("/me/mailbox")
def set_mailbox(data: MailboxInput, db: DB, user: Actor) -> dict[str, Any]:
    email = mail_address(data.email)
    if not email:
        raise DomainError("SMTP_EMAIL", "Укажите адрес почтового ящика", 422, "email")
    host = data.smtp_host.lower()
    password = data.password.get_secret_value()
    # Connecting verifies credentials and TLS only. No test letter is sent.
    with smtp_connection(host, data.smtp_port, email, password):
        pass
    advisory(db, f"personal-mailbox:{user.id}")
    box = mailbox_for(db, user.id)
    if box is None:
        box = PersonalMailbox(user_id=user.id)
        db.add(box)
    else:
        box.version += 1
    box.email, box.smtp_host, box.smtp_port = email, host, data.smtp_port
    box.credential = cipher().encrypt(password.encode()).decode()
    db.flush()
    audit(db, user, "personal_mailbox", box.id, "linked")
    return mailbox_view(box)


@router.delete("/me/mailbox")
def remove_mailbox(db: DB, user: Actor) -> dict[str, Any]:
    advisory(db, f"personal-mailbox:{user.id}")
    box = mailbox_for(db, user.id)
    if box:
        audit(db, user, "personal_mailbox", box.id, "unlinked")
        db.delete(box)
        db.flush()
    return mailbox_view(None)


def proposal_to_send(db: Session, user: User, document_id: str) -> tuple[CommercialDocument, CRMRequest]:
    doc = db.get(CommercialDocument, document_id)
    if doc is None or doc.kind != "proposal":
        raise DomainError("NOT_FOUND", "КП не найдено", 404)
    req = check_request(db, user, doc.request_id, "documents.write")
    require_permission(db, user, "exports.download", doc.request_id)
    return doc, req


def recipient(db: Session, user: User, client_id: str, contact_id: str | None) -> tuple[Counterparty, Contact | None]:
    client: Counterparty = check_client(db, user, client_id)
    contact = db.get(Contact, contact_id) if contact_id else None
    if client.archived or client.kind not in ("client", "both") or (
        contact_id and (contact is None or contact.archived or contact.client_id != client.id)
    ):
        raise DomainError("MAIL_RECIPIENT_UNAVAILABLE", "Получатель недоступен", 404)
    return client, contact


def recipient_view(client: Counterparty, contact: Contact | None = None) -> dict[str, Any] | None:
    email = mail_address(contact.email if contact else client.email)
    if not email:
        return None
    name = contact.name if contact else client.name
    label = f"{name} · {client.name}" if contact else name
    return {"client_id": client.id, "contact_id": contact.id if contact else None,
            "client_name": client.name, "name": name, "label": label, "email": email}


@router.get("/proposals/{document_id}/email-recipients")
def email_recipients(document_id: str, db: DB, user: Actor,
                     q: Annotated[str, Query(max_length=200)] = "") -> dict[str, Any]:
    doc, req = proposal_to_send(db, user, document_id)
    require_permission(db, user, "clients.read")
    client_id = party_root(db, doc.client_id)
    clients = select(Counterparty).where(
        client_predicate(db, user), Counterparty.archived.is_(False), Counterparty.kind.in_(("client", "both")),
    )
    parties = clients.where(Counterparty.email.is_not(None))
    contacts = select(Contact, Counterparty).join(Counterparty, Contact.client_id == Counterparty.id).where(
        Counterparty.id.in_(clients.with_only_columns(Counterparty.id)),
        Contact.archived.is_(False), Contact.email.is_not(None),
    )
    q = q.strip()
    if q:
        parts = search_parts(q)
        if not parts:
            return {"items": [], "preferred": None}
        parties = parties.where(*(Counterparty.search_text.contains(part) for part in parts))
        contacts = contacts.where(or_(Contact.name.icontains(q, autoescape=True),
                                      Contact.email.icontains(q, autoescape=True),
                                      Counterparty.name.icontains(q, autoescape=True)))
    else:
        parties = parties.where(Counterparty.id == client_id)
        contacts = contacts.where(Contact.client_id == client_id)
    party_rows = [view for row in db.scalars(parties.order_by(Counterparty.name).limit(30))
                  if (view := recipient_view(row))]
    contact_rows = [view for contact, company in db.execute(contacts.order_by(Contact.name).limit(50))
                    if (view := recipient_view(company, contact))]
    preferred = None
    if not q:
        preferred = (next((r for r in contact_rows if r["contact_id"] == req.contact_id), None)
                     or next(iter(party_rows or contact_rows), None))
    return {"items": party_rows + contact_rows, "preferred": preferred}


def template_key(client_id: str, contact_id: str | None) -> str:
    return f"contact:{contact_id}" if contact_id else f"client:{client_id}"


def find_template(db: Session, user: User, client_id: str, contact_id: str | None) -> ProposalMailTemplate | None:
    return db.scalar(select(ProposalMailTemplate).where(
        ProposalMailTemplate.user_id == user.id,
        ProposalMailTemplate.recipient_key == template_key(client_id, contact_id),
    ))


@router.get("/proposals/{document_id}/email-template")
def get_email_template(document_id: str, db: DB, user: Actor,
                       client_id: Annotated[str, Query(min_length=1, max_length=36)],
                       contact_id: Annotated[str | None, Query(min_length=1, max_length=36)] = None) -> dict[str, Any]:
    proposal_to_send(db, user, document_id)
    recipient(db, user, client_id, contact_id)
    personal = find_template(db, user, client_id, contact_id) if contact_id else None
    company = None if personal else find_template(db, user, client_id, None)
    return {"body": personal.body if personal else company.body if company else None,
            "source": "contact" if personal else "company" if company else None}


@router.put("/proposals/{document_id}/email-template")
def save_email_template(document_id: str, data: TemplateInput, db: DB, user: Actor) -> dict[str, Any]:
    proposal_to_send(db, user, document_id)
    recipient(db, user, data.client_id, data.contact_id)
    key = template_key(data.client_id, data.contact_id)
    advisory(db, f"proposal-mail-template:{user.id}:{key}")
    row = find_template(db, user, data.client_id, data.contact_id)
    if not data.body:
        if row:
            db.delete(row)
    elif row:
        row.body = data.body
        row.version += 1
    else:
        db.add(ProposalMailTemplate(user_id=user.id, recipient_key=key, body=data.body))
    return {"body": data.body or None}


def email_view(mail: ProposalEmail, job: OutboxEvent) -> dict[str, Any]:
    return {"id": mail.id, "to": mail.to, "cc": COMPANY_CC, "subject": mail.subject,
            "status": job.status, "error": job.error, "created_at": mail.created_at, "finished_at": job.finished_at}


@router.get("/proposals/{document_id}/emails")
def proposal_emails(document_id: str, db: DB, user: Actor) -> dict[str, Any]:
    proposal_to_send(db, user, document_id)
    rows = db.execute(select(ProposalEmail, OutboxEvent).join(OutboxEvent, ProposalEmail.job_id == OutboxEvent.id)
                      .where(ProposalEmail.document_id == document_id, ProposalEmail.author_id == user.id)
                      .order_by(ProposalEmail.created_at.desc(), ProposalEmail.id).limit(20))
    return {"items": [email_view(mail, job) for mail, job in rows]}


def check_size(size: int) -> None:
    if size > MAX_ATTACHMENT_BYTES:
        raise DomainError("MAIL_ATTACHMENT_SIZE", "Вложения превышают 18 МБ. Уберите часть сертификатов",
                          422, "certificate_ids")


@router.post("/proposals/{document_id}/emails", status_code=202)
def queue_email(document_id: str, data: ProposalEmailInput, db: DB, user: Actor,
                idempotency_key: Annotated[str | None, Header()] = None) -> dict[str, Any]:
    doc, _ = proposal_to_send(db, user, document_id)

    def operation() -> dict[str, Any]:
        box = mailbox_for(db, user.id)
        if box is None:
            raise DomainError("MAILBOX_REQUIRED", "Подключите свою почту в настройках аккаунта")
        check_smtp_settings(box.smtp_host, box.smtp_port)
        if doc.status in ("cancelled", "replaced", "rejected") or not doc.files.get("pdf"):
            raise DomainError("DOCUMENT_STATE", "КП недоступно для отправки")
        company, contact = recipient(db, user, data.client_id, data.contact_id)
        target = recipient_view(company, contact)
        if not target:
            raise DomainError("MAIL_RECIPIENT_ADDRESS", "У получателя нет подходящего почтового адреса", 422,
                              "client_id")
        size = int(doc.files["pdf"]["size"])
        if data.certificate_ids:
            from app.communication.certificates import certificate_files

            size += sum(row.size for row in certificate_files(db, user, doc.request_id, data.certificate_ids))
        check_size(size)

        mail_id = str(uuid4())
        job = OutboxEvent(event_key=f"proposal-mail:{mail_id}", kind="proposal.mail", payload={"mail_id": mail_id})
        db.add(job)
        db.flush()
        mail = ProposalEmail(
            id=mail_id, document_id=doc.id, author_id=user.id, mailbox_id=box.id, job_id=job.id,
            client_id=company.id, contact_id=contact.id if contact else None, sender=box.email,
            to=target["email"], subject=data.subject, body=data.body, certificate_ids=data.certificate_ids,
        )
        db.add(mail)
        db.flush()
        audit(db, user, "document", doc.id, "proposal_email_queued",
              after={"mail_id": mail.id, "client_id": company.id, "contact_id": mail.contact_id})
        return {"mail_id": mail.id}

    def current(result: dict[str, Any]) -> dict[str, Any]:
        mail = db.get(ProposalEmail, result["mail_id"])
        job = db.get(OutboxEvent, mail.job_id) if mail else None
        if mail is None or job is None:
            raise DomainError("NOT_FOUND", "Письмо не найдено", 404)
        return email_view(mail, job)

    return idem(db, user, idempotency_key, f"proposal-mail:{document_id}", data.model_dump(mode="json"),
                operation, current)


def deliver_proposal_email(db: Session, event: OutboxEvent) -> None:
    mail = db.get(ProposalEmail, event.payload["mail_id"])
    if mail is None:
        raise DomainError("MAIL_NOT_FOUND", "Письмо не найдено", 404)
    user = db.get(User, mail.author_id)
    if user is None or not user.active:
        raise DomainError("FORBIDDEN", "Автору письма недоступна отправка", 403)

    doc, _ = proposal_to_send(db, user, mail.document_id)
    advisory(db, f"request-commerce:{doc.request_id}")
    req = lock(db, CRMRequest, doc.request_id)
    doc = lock(db, CommercialDocument, doc.id)
    advisory(db, f"personal-mailbox:{user.id}")
    box = mailbox_for(db, user.id)
    if box is None or box.id != mail.mailbox_id or box.email != mail.sender:
        raise DomainError("MAILBOX_CHANGED", "Почта изменилась. Подготовьте письмо заново")

    company, contact = recipient(db, user, mail.client_id, mail.contact_id)
    target = recipient_view(company, contact)
    if not target or target["email"] != mail.to:
        raise DomainError("MAIL_RECIPIENT_CHANGED", "Адрес получателя изменился. Подготовьте письмо заново")
    if doc.status in ("cancelled", "replaced", "rejected") or not doc.files.get("pdf"):
        raise DomainError("DOCUMENT_STATE", "КП недоступно для отправки")
    attachments = [(f"{document_file_name(doc)}.pdf", read_file(doc.files["pdf"]))]
    if mail.certificate_ids:
        from app.communication.certificates import certificate_attachments

        attachments.extend(certificate_attachments(db, user, doc.request_id, mail.certificate_ids))
    check_size(sum(len(content) for _, content in attachments))

    now = utcnow()
    message = EmailMessage(policy=SMTP)
    message["From"], message["To"], message["Cc"] = box.email, mail.to, COMPANY_CC
    message["Subject"], message["Date"] = mail.subject, format_datetime(now)
    message["Message-ID"] = f"<crm-proposal-{mail.id}@{box.email.rsplit('@', 1)[-1]}>"
    message.set_content(mail.body, cte="quoted-printable")
    for filename, content in attachments:
        message.add_attachment(content, maintype="application", subtype="pdf", filename=filename)
    # The worker rolls the document update back if SMTP rejects the message.
    record_document_delivery(db, user, req, doc, now, "email")
    notify(db, user.id, f"proposal-mail-sent:{mail.id}", "КП отправлено по почте", "request", doc.request_id)
    db.flush()
    send_proposal_message(box, message, mail.to)


def notify_proposal_email_failure(db: Session, event: OutboxEvent) -> None:
    mail = db.get(ProposalEmail, event.payload.get("mail_id"))
    doc = db.get(CommercialDocument, mail.document_id) if mail else None
    if mail and doc:
        title = ("Проверьте почту: результат отправки КП неизвестен" if event.error == "SMTP_RESULT_UNKNOWN"
                 else "Не удалось отправить КП по почте")
        notify(db, mail.author_id, f"proposal-mail-failed:{mail.id}", title, "request", doc.request_id)
