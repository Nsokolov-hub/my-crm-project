from email import policy
from email.parser import BytesParser
from uuid import uuid4

import pytest
from sqlalchemy import select

from app.commerce import personal_smtp
from app.commerce.models import CommercialDocument
from app.commerce.proposal_mail_models import PersonalMailbox
from app.communication.worker import process_events
from app.core.models import AuditEvent
from app.core.security import cipher
from app.crm.models import Contact, Counterparty, Request
from tests.support.business import cmd, issue, structured
from tests.support.crm import login

APP_PASSWORD = "only-used-by-the-stub"


@pytest.fixture
def smtp_stub(monkeypatch):
    state = {"connections": [], "recipients": [], "messages": [], "reject_cc": False}

    class SMTP:
        def __init__(self, host, port, timeout, context=None):
            state["connections"].append((host, port, timeout))
            self.secure = context is not None

        def starttls(self, *, context):
            assert context.check_hostname
            self.secure = True

        def login(self, email, password):
            assert self.secure
            assert email == "sender@example.com" and password == APP_PASSWORD

        def mail(self, address):
            assert address == "sender@example.com"
            return 250, b"OK"

        def rcpt(self, recipient):
            state["recipients"].append(recipient)
            if state["reject_cc"] and recipient == personal_smtp.COMPANY_CC:
                return 550, b"not allowed"
            return 250, b"OK"

        def data(self, content):
            state["messages"].append(BytesParser(policy=policy.default).parsebytes(content))
            return 250, b"OK"

        def close(self):
            pass

    monkeypatch.setattr(personal_smtp.smtplib, "SMTP", SMTP)
    monkeypatch.setattr(personal_smtp.smtplib, "SMTP_SSL", SMTP)
    return state


def mailbox_input():
    return {"email": "sender@example.com", "smtp_host": "smtp.yandex.ru", "smtp_port": 587,
            "password": APP_PASSWORD}


def test_mailbox_uses_tls_and_is_private(crm, smtp_stub):
    login(crm)
    client = crm["client"]
    path = "/api/v1/me/mailbox"
    denied = client.put(path, json={**mailbox_input(), "smtp_host": "127.0.0.1"})
    assert denied.status_code == 422 and smtp_stub["connections"] == []
    saved = client.put(path, json=mailbox_input())
    assert saved.status_code == 200 and saved.json()["mailbox"]["email"] == "sender@example.com"
    assert APP_PASSWORD not in saved.text
    assert smtp_stub["messages"] == []
    with crm["sessions"]() as db:
        box = db.scalar(select(PersonalMailbox))
        assert box.credential != APP_PASSWORD and cipher().decrypt(box.credential.encode()).decode() == APP_PASSWORD
        for row in db.scalars(select(AuditEvent).where(AuditEvent.entity_type == "personal_mailbox")):
            assert row.after is None and row.before is None
    login(crm, crm["manager"].email)
    assert client.get(path).json()["mailbox"] is None
    login(crm)
    assert client.delete(path).json()["mailbox"] is None


def proposal_and_contact(crm):
    request, data, _, _ = structured(crm)
    calculation = cmd(crm, f"/requests/{request['id']}/calculations", data)
    proposal = issue(crm, request, calculation)
    with crm["sessions"].begin() as db:
        db.get(Counterparty, request["client_id"]).email = "company@example.com"
        contact = Contact(client_id=request["client_id"], name="Irene Sample", email="irene@example.com")
        db.add(contact)
        db.flush()
        db.get(Request, request["id"]).contact_id = contact.id
        contact_id = contact.id
    return proposal, request["client_id"], contact_id


def test_proposal_email_copies_company_and_attaches_pdf_once(crm, smtp_stub):
    proposal, client_id, contact_id = proposal_and_contact(crm)
    client = crm["client"]
    base = f"/api/v1/proposals/{proposal['id']}"
    target = {"client_id": client_id, "contact_id": contact_id}
    options = client.get(base + "/email-recipients", params={"q": "Irene"}).json()
    assert [row["email"] for row in options["items"]] == ["irene@example.com"]
    defaults = client.get(base + "/email-recipients").json()
    assert defaults["preferred"]["contact_id"] == contact_id
    assert client.put(base + "/email-template", json={"client_id": client_id, "body": "Шаблон компании"}).status_code == 200
    assert client.get(base + "/email-template", params=target).json()["body"] == "Шаблон компании"
    assert client.put(base + "/email-template", json={**target, "body": "Ирина, добрый день!"}).status_code == 200
    assert client.get(base + "/email-template", params=target).json()["source"] == "contact"
    assert client.get(base + "/email-template", params={"client_id": client_id}).json()["body"] == "Шаблон компании"

    assert client.put("/api/v1/me/mailbox", json=mailbox_input()).status_code == 200
    data = {**target, "subject": "Коммерческое предложение", "body": "Ирина, добрый день!"}
    headers = {"Idempotency-Key": str(uuid4())}
    queued = client.post(base + "/emails", json=data, headers=headers)
    assert queued.status_code == 202, queued.text
    assert queued.json()["status"] == "pending" and smtp_stub["messages"] == []
    retry = client.post(base + "/emails", json=data, headers=headers)
    assert retry.json()["id"] == queued.json()["id"]

    with crm["sessions"].begin() as db:
        result = process_events(db)
        assert result["succeeded"] == 1
        doc = db.get(CommercialDocument, proposal["id"])
        assert doc.status == "sent" and doc.sent_channel == "email"
    assert smtp_stub["recipients"] == ["irene@example.com", "info@ogk-chem.ru"]
    message, = smtp_stub["messages"]
    assert str(message["To"]) == "irene@example.com" and str(message["Cc"]) == "info@ogk-chem.ru"
    assert "Ирина" in message.get_body().get_content()
    pdf, = message.iter_attachments()
    assert pdf.get_content_type() == "application/pdf" and pdf.get_payload(decode=True).startswith(b"%PDF")
    assert client.get(base + "/emails").json()["items"][0]["status"] == "succeeded"


def test_rejected_company_copy_does_not_send_or_mark_proposal(crm, smtp_stub):
    proposal, client_id, _ = proposal_and_contact(crm)
    client = crm["client"]
    base = f"/api/v1/proposals/{proposal['id']}/emails"
    assert client.put("/api/v1/me/mailbox", json=mailbox_input()).status_code == 200
    smtp_stub["reject_cc"] = True
    response = client.post(base, json={"client_id": client_id, "subject": "КП", "body": ""},
                           headers={"Idempotency-Key": str(uuid4())})
    assert response.status_code == 202, response.text
    with crm["sessions"].begin() as db:
        assert process_events(db)["failed"] == 1
        doc = db.get(CommercialDocument, proposal["id"])
        assert doc.sent_at is None and doc.status == "issued"
    assert smtp_stub["messages"] == []
    history = client.get(base).json()["items"]
    assert history[0]["status"] == "failed" and history[0]["error"] == "SMTP_REJECTED"
