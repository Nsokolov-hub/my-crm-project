"""Validate the configured mail transport and deliver through authenticated TLS."""

import re
import smtplib
import ssl
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from email.message import EmailMessage

from cryptography.fernet import InvalidToken
from email_validator import EmailNotValidError, validate_email

from app.core.config import settings
from app.core.errors import DomainError
from app.core.security import cipher

from .proposal_mail_models import PersonalMailbox

COMPANY_CC = "info@ogk-chem.ru"
MAX_ATTACHMENT_BYTES = 18 * 1024 * 1024


def smtp_hosts() -> list[str]:
    configured = settings.crm_personal_smtp_hosts.split(",") + [settings.smtp_host]
    return sorted({host for value in configured if (
        host := value.strip().lower()
    ) and re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,251}[a-z0-9]", host) and "." in host})


def mail_address(value: str | None) -> str | None:
    if not value:
        return None
    try:
        return validate_email(value.strip(), check_deliverability=False, allow_smtputf8=False).ascii_email
    except EmailNotValidError:
        return None


def check_smtp_settings(host: str, port: int) -> None:
    if host not in smtp_hosts() or port not in (465, 587):
        raise DomainError("SMTP_SETTINGS", "Выберите разрешённый SMTP-сервер и защищённый порт 465 или 587",
                          422, "smtp_host")


def smtp_reply_error(code: int) -> DomainError:
    return DomainError("SMTP_REJECTED", "Почтовый сервер отклонил отправку письма",
                       503 if 400 <= code < 500 else 422)


@contextmanager
def smtp_connection(host: str, port: int, email: str, password: str) -> Iterator[smtplib.SMTP]:
    check_smtp_settings(host, port)
    tls = ssl.create_default_context()
    smtp: smtplib.SMTP | None = None
    try:
        smtp = (smtplib.SMTP_SSL(host, port, timeout=12, context=tls) if port == 465
                else smtplib.SMTP(host, port, timeout=12))
        if port == 587:
            smtp.starttls(context=tls)
        smtp.login(email, password)
        yield smtp
    except smtplib.SMTPAuthenticationError as exc:
        raise DomainError("SMTP_AUTH", "Почта отклонила вход. Проверьте адрес и пароль приложения",
                          503 if 400 <= exc.smtp_code < 500 else 422) from None
    except smtplib.SMTPNotSupportedError:
        raise DomainError("SMTP_UNSUPPORTED", "Сервер не поддерживает защищённую отправку с паролем приложения") from None
    except smtplib.SMTPResponseException as exc:
        raise smtp_reply_error(exc.smtp_code) from None
    except ssl.SSLCertVerificationError:
        raise DomainError("SMTP_CERTIFICATE", "Не удалось проверить сертификат почтового сервера") from None
    except (OSError, smtplib.SMTPException):
        raise DomainError("SMTP_UNAVAILABLE", "Не удалось соединиться с почтовым сервером", 503) from None
    finally:
        if smtp is not None:
            with suppress(OSError):
                smtp.close()


def send_proposal_message(mailbox: PersonalMailbox, message: EmailMessage, recipient: str) -> None:
    try:
        password = cipher().decrypt(mailbox.credential.encode()).decode()
    except (InvalidToken, UnicodeError):
        raise DomainError("SMTP_CREDENTIAL_INVALID", "Подключите почту заново") from None
    with smtp_connection(mailbox.smtp_host, mailbox.smtp_port, mailbox.email, password) as smtp:
        code, _ = smtp.mail(mailbox.email)
        if code != 250:
            raise smtp_reply_error(code)
        # Submit the message only when the server accepted the main recipient and company copy.
        for address in dict.fromkeys((recipient, COMPANY_CC)):
            code, _ = smtp.rcpt(address)
            if code not in (250, 251):
                raise smtp_reply_error(code)
        try:
            code, _ = smtp.data(message.as_bytes())
        except smtplib.SMTPDataError as exc:
            raise smtp_reply_error(exc.smtp_code) from None
        except (OSError, smtplib.SMTPException):
            raise DomainError("SMTP_RESULT_UNKNOWN",
                              "Проверьте исходящую почту перед повторной отправкой") from None
        if code != 250:
            raise smtp_reply_error(code)
