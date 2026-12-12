"""Certificate registry keyed by the article on the quote, independently of its supplier."""

import hashlib
import re
import unicodedata
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, File, Header, Query, UploadFile
from fastapi.responses import StreamingResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.commerce.models import Product, Quote
from app.communication.attachments import (
    archive_response,
    attachment_response,
    protect_upload_source,
    register_file,
    upload_maximum,
    verified_download,
)
from app.communication.files import safe_path, upload_name, validate_upload
from app.communication.models import FileRecord
from app.core.db import DB, as_utc
from app.core.errors import DomainError
from app.core.models import User
from app.core.security import Actor, check_request, require_permission
from app.core.service import audit, idem, prefetch
from app.core.service import page as paginate
from app.crm.models import Nomenclature, QuoteItem, QuoteSheet

router = APIRouter(tags=['Сертификаты'])
MAX_FILES = 100
# The existing HTTP ingress allows 26 MiB for uploads, including multipart framing.
BATCH_LIMIT = 25 * 1024 * 1024
SEPARATOR = re.compile(r'[\s_()\[\]{};,]')


def article_key(article: str | None) -> str:
    return unicodedata.normalize('NFC', article or '').strip().casefold()


def catalogue_articles(db: Session) -> dict[str, str]:
    articles = select(Nomenclature.article).where(Nomenclature.article.is_not(None)).union(
        select(Product.article).where(Product.article != '')
    )
    result: dict[str, str] = {}
    for article in sorted(value.strip() for value in db.scalars(articles) if value and value.strip()):
        result.setdefault(article_key(article), article)
    return result


def filename_article(filename: str, known: dict[str, str]) -> str:
    stem = article_key(Path(filename).stem)
    if stem in known:
        return stem

    separators = [match.start() for match in SEPARATOR.finditer(stem)]
    matches = [
        (start, end, stem[start:end])
        for start in [0, *(offset + 1 for offset in separators)]
        for end in [*separators, len(stem)]
        if start < end and stem[start:end] in known
    ]
    # A shorter article can be part of a longer one, e.g. A from A_12. Only complete,
    # independent matches count when deciding whether a filename is ambiguous.
    keys = {
        key for start, end, key in matches
        if not any(a <= start and end <= b and (a, b) != (start, end) for a, b, _ in matches)
    }
    if len(keys) != 1:
        explanation = 'артикул не найден в каталоге' if not keys else 'найдено несколько артикулов'
        raise DomainError(
            'CERTIFICATE_ARTICLE_INVALID',
            f'«{filename}»: {explanation}. Назовите файл «артикул.pdf».',
            422, 'files',
        )
    return next(iter(keys))


@dataclass(frozen=True)
class PreparedCertificate:
    name: str
    article: str
    key: str
    content: bytes
    checksum: str


def prepare_uploads(db: Session, files: list[UploadFile]) -> list[PreparedCertificate]:
    if not files or len(files) > MAX_FILES:
        raise DomainError('CERTIFICATE_FILES_REQUIRED', 'Выберите от 1 до 100 PDF-файлов', 422, 'files')
    names = [upload_name(file.filename or '') for file in files]
    known = catalogue_articles(db)
    matches = []
    issues = []
    for name in names:
        if Path(name).suffix.lower() != '.pdf':
            issues.append(f'«{name or "Без имени"}»: нужен файл PDF.')
            continue
        try:
            matches.append(filename_article(name, known))
        except DomainError as exc:
            issues.append(exc.message)
    if issues:
        raise DomainError('CERTIFICATE_BATCH_INVALID', '\n'.join(issues), 422, 'files')

    maximum = min(upload_maximum(db), BATCH_LIMIT)
    total = 0
    prepared = []
    for file, name, key in zip(files, names, matches, strict=True):
        bound = min(maximum, BATCH_LIMIT - total)
        content = file.file.read(bound + 1)
        total += len(content)
        if len(content) > maximum or total > BATCH_LIMIT:
            raise DomainError('CERTIFICATE_BATCH_TOO_LARGE', 'Пакет должен быть не больше 25 МБ и соблюдать лимит одного файла', 413, 'files')
        try:
            validate_upload(name, file.content_type, content)
        except DomainError as exc:
            raise DomainError(exc.code, f'«{name}»: {exc.message}', exc.status, 'files') from None
        prepared.append(PreparedCertificate(name, known[key], key, content, hashlib.sha256(content).hexdigest()))
    return prepared


def certificate_view(row: FileRecord) -> dict[str, Any]:
    return {'id': row.id, 'article': row.certificate_article, 'name': row.name, 'size': row.size,
            'status': row.status, 'created_at': as_utc(row.created_at).isoformat()}


@router.get('/certificates')
def list_certificates(db: DB, user: Actor, q: Annotated[str, Query(max_length=250)] = '',
                      page: int = 1, page_size: int = 25) -> dict:
    require_permission(db, user, 'catalog.read')
    statement = select(FileRecord).where(FileRecord.certificate_article_key.is_not(None))
    if q.strip():
        statement = statement.where(
            FileRecord.certificate_article_key.contains(article_key(q), autoescape=True)
            | FileRecord.name.icontains(q.strip(), autoescape=True)
        )
    result = paginate(db, statement.order_by(FileRecord.created_at.desc(), FileRecord.id), page, page_size)
    rows = prefetch(db, FileRecord, (item['id'] for item in result['items']))
    result['items'] = [certificate_view(rows[item['id']]) for item in result['items']]
    return result


@router.post('/certificates/batch', status_code=201)
def upload_certificates(
    files: Annotated[list[UploadFile], File(min_length=1, max_length=MAX_FILES)],
    db: DB,
    user: Actor,
    idempotency_key: Annotated[str | None, Header()] = None,
) -> dict:
    require_permission(db, user, 'catalog.read')
    require_permission(db, user, 'files.upload')
    batch = prepare_uploads(db, files)
    stored_keys: list[str] = []

    def operation() -> dict:
        # A concurrent upload can contain some of the same files in a different order.
        for file in sorted(batch, key=lambda value: value.checksum):
            protect_upload_source(db, file.checksum, 'general', 'certificate_article_key', file.key)
        items = []
        added = 0
        for file in batch:
            row = db.scalar(select(FileRecord).where(FileRecord.certificate_article_key == file.key,
                                                    FileRecord.sha256 == file.checksum))
            if row is None:
                row = register_file(db, user, file.name, 'application/pdf', file.content,
                                    certificate_article=file.article, certificate_article_key=file.key)
                stored_keys.append(row.storage_key)
                audit(db, user, 'file', row.id, 'certificate_registered', after={'article': file.article})
                added += 1
            items.append(certificate_view(row))
        return {'items': items, 'added': added, 'duplicates': len(batch) - added}

    try:
        return idem(db, user, idempotency_key, 'certificates:upload', [
            {'name': file.name, 'article': file.key, 'sha256': file.checksum} for file in batch
        ], operation)
    except Exception:
        for key in stored_keys:
            with suppress(OSError):
                safe_path(key).unlink(missing_ok=True)
        raise


def request_certificates(db: Session, request_id: str):
    articles = (
        select(Nomenclature.article).select_from(QuoteItem)
        .join(QuoteSheet, QuoteSheet.id == QuoteItem.quote_id)
        .join(Nomenclature, Nomenclature.id == QuoteItem.nomenclature_id)
        .where(QuoteSheet.request_id == request_id, QuoteSheet.archived.is_(False), QuoteItem.archived.is_(False))
        .union(select(Product.article).select_from(Quote).join(Product, Product.id == Quote.product_id)
               .where(Quote.request_id == request_id))
    )
    keys = {article_key(article) for article in db.scalars(articles) if article}
    keys.discard('')
    return select(FileRecord).where(FileRecord.certificate_article_key.in_(keys))


def certificate_files(db: Session, user: User, request_id: str, certificate_ids: list[str]) -> list[FileRecord]:
    """Validate the request and all selected clean certificates before a download or a queued email."""
    if not certificate_ids:
        return []
    if len(certificate_ids) > MAX_FILES or len(set(certificate_ids)) != len(certificate_ids):
        raise DomainError('CERTIFICATE_SELECTION_INVALID', 'Выберите до 100 разных сертификатов', 422, 'certificate_ids')
    check_request(db, user, request_id)
    require_permission(db, user, 'exports.download', request_id)
    rows = {row.id: row for row in db.scalars(request_certificates(db, request_id).where(
        FileRecord.id.in_(certificate_ids)
    ))}
    if len(rows) != len(certificate_ids):
        raise DomainError('CERTIFICATE_NOT_FOUND', 'Сертификат не относится к квотам этой заявки', 404, 'certificate_ids')
    if any(row.status != 'clean' for row in rows.values()):
        raise DomainError('FILE_NOT_READY', 'Выберите сертификаты, прошедшие проверку файла', 409, 'certificate_ids')
    return [rows[entity_id] for entity_id in certificate_ids]


def certificate_attachments(db: Session, user: User, request_id: str, certificate_ids: list[str]) -> list[tuple[str, bytes]]:
    return [(row.name, verified_download(db, user, row))
            for row in certificate_files(db, user, request_id, certificate_ids)]


@router.get('/requests/{request_id}/certificates')
def list_request_certificates(request_id: str, db: DB, user: Actor) -> dict:
    check_request(db, user, request_id)
    rows = db.scalars(request_certificates(db, request_id).order_by(
        FileRecord.certificate_article_key, FileRecord.created_at.desc(), FileRecord.id))
    return {'items': [certificate_view(row) for row in rows]}


@router.get('/requests/{request_id}/certificates/archive')
def download_request_certificates(request_id: str, db: DB, user: Actor) -> StreamingResponse:
    request = check_request(db, user, request_id)
    require_permission(db, user, 'exports.download', request_id)
    rows = db.scalars(request_certificates(db, request_id).where(FileRecord.status == 'clean').order_by(
        FileRecord.certificate_article_key, FileRecord.created_at.desc(), FileRecord.id)).all()
    if not rows:
        raise DomainError('CERTIFICATE_NOT_FOUND', 'В заявке пока нет проверенных сертификатов', 404)
    return archive_response(((row, verified_download(db, user, row)) for row in rows), f'Сертификаты заявки {request.number}')


@router.get('/requests/{request_id}/certificates/{file_id}/download')
def download_request_certificate(request_id: str, file_id: str, db: DB, user: Actor) -> StreamingResponse:
    row, = certificate_files(db, user, request_id, [file_id])
    return attachment_response(row, verified_download(db, user, row))
