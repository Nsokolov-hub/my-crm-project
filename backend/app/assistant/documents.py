"""Private chat attachments, separately confirmed knowledge and bounded fragment retrieval."""

import io
import json
import logging
import zlib
from collections.abc import Callable
from contextlib import suppress
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated, Any, Iterator, Literal
from urllib.parse import quote

from cryptography.fernet import InvalidToken
from fastapi import APIRouter, File, Form, UploadFile
from fastapi.responses import Response
from openpyxl import load_workbook
from PIL import Image
from pydantic import BaseModel, ValidationError
from sqlalchemy import or_, select
from sqlalchemy.orm import Session, sessionmaker, undefer

from app.assistant.access import require_assistant, require_manager
from app.assistant.chat import AssistantChatSource, ChatContext, ConversationRef
from app.assistant.history import history_key
from app.assistant.inference import docx_lines
from app.assistant.models import AssistantDocument
from app.assistant.ocr import pdf_page_count, pdf_page_source, recognize_table
from app.assistant.semantic import (
    INDEX_VERSION,
    SearchIndex,
    SemanticRanker,
    build_index,
    decode_index,
    encode_index,
)
from app.communication.attachments import protect_upload_source
from app.communication.files import (
    safe_path,
    scan_content,
    store_quarantine,
    validate_upload,
    verified_content,
)
from app.core.config import settings
from app.core.db import DB, SessionLocal, utcnow
from app.core.errors import DomainError
from app.core.models import User
from app.core.security import Actor, can, cipher
from app.core.service import advisory, audit
from app.crm.table_imports import string_value

router = APIRouter(prefix='/chat/documents')
logger = logging.getLogger('crm.assistant.documents')
FORMATS = {'.pdf', '.docx', '.xlsx', '.csv', '.txt', '.png', '.jpg', '.jpeg', '.webp'}
MAX_PAGES = 60
MAX_CHARS = 220_000
FRAGMENT_CHARS = 1500


def view(row: AssistantDocument) -> dict[str, Any]:
    return {'id': row.id, 'name': row.name, 'size': row.size, 'media_type': row.media_type,
            'status': row.status, 'error': row.error, 'processed_fragments': row.processed_fragments,
            'published_at': row.published_at,
            'category': row.category, 'outdated': row.outdated, 'created_at': row.created_at}


def owned(db: Session, user: User, ref: ConversationRef):
    key = history_key(db, user, ref)
    if not ref.thread_id:
        raise DomainError('THREAD_ID', 'Выберите диалог')
    return select(AssistantDocument).where(AssistantDocument.owner_id == user.id,
        AssistantDocument.context_key == key, AssistantDocument.thread_id == ref.thread_id,
        AssistantDocument.status != 'removed')


def editable(db: Session, user: User, identifier: str) -> AssistantDocument:
    row = db.scalar(select(AssistantDocument).where(AssistantDocument.id == identifier,
        AssistantDocument.owner_id == user.id, AssistantDocument.status != 'removed').with_for_update())
    if row is None or history_key(db, user, ConversationRef.model_validate(row.context_ref)) != row.context_key:
        raise DomainError('NOT_FOUND', 'Документ не найден или недоступен', 404)
    return row


@router.post('/list')
def list_documents(body: ConversationRef, db: DB, user: Actor) -> dict:
    return {'items': [view(row) for row in db.scalars(owned(db, user, body).order_by(AssistantDocument.created_at))]}


@router.post('/upload')
def upload(db: DB, user: Actor, context: Annotated[str, Form()], file: Annotated[UploadFile, File()]) -> dict:
    try:
        ref = ConversationRef.model_validate_json(context)
    except ValidationError:
        raise DomainError('AI_DOCUMENT_CONTEXT', 'Не удалось определить диалог', 422) from None
    statement = owned(db, user, ref)
    assert ref.thread_id is not None
    limit = settings.crm_ai_document_max_bytes
    data = file.file.read(limit + 1)
    if not data or len(data) > limit:
        raise DomainError('AI_DOCUMENT_SIZE', f'Размер файла должен быть от 1 байта до {limit // 1048576} МБ', 413)
    name, media = validate_upload(file.filename or '', file.content_type, data)
    if Path(name).suffix.lower() not in FORMATS:
        raise DomainError('AI_DOCUMENT_FORMAT', 'Выберите PDF, DOCX, XLSX, CSV, TXT, PNG, JPEG или WEBP', 422)
    from hashlib import sha256
    checksum = sha256(data).hexdigest()
    protect_upload_source(db, checksum, 'general', 'chat_id', ref.thread_id)
    advisory(db, f'assistant-document:{user.id}:{ref.thread_id}')
    rows = db.scalars(statement).all()
    duplicate = next((row for row in rows if row.sha256 == checksum), None)
    if duplicate:
        return view(duplicate)
    if len(rows) >= settings.crm_ai_document_max_files:
        raise DomainError('AI_DOCUMENT_LIMIT', 'Достигнут лимит файлов в диалоге', 422)
    key, digest = store_quarantine(data)
    try:
        row = AssistantDocument(owner_id=user.id, context_key=history_key(db, user, ref),
            context_ref=ref.model_dump(), thread_id=ref.thread_id, name=name, media_type=media,
            size=len(data), sha256=digest, storage_key=key, available_at=utcnow())
        db.add(row)
        db.flush()
        audit(db, user, 'assistant_document', row.id, 'uploaded', after={'size': row.size, 'sha256': digest})
    except Exception:
        with suppress(OSError):
            safe_path(key).unlink(missing_ok=True)
        raise
    return view(row)


@router.post('/{identifier}/retry')
def retry(identifier: str, db: DB, user: Actor) -> dict:
    row = editable(db, user, identifier)
    if row.status != 'failed':
        raise DomainError('AI_DOCUMENT_STATE', 'Повтор обработки доступен для файлов с ошибкой', 409)
    row.status, row.error, row.attempts = 'queued', None, 0
    row.processed_fragments, row.started_at, row.finished_at = 0, None, None
    row.version += 1
    row.available_at = utcnow()
    audit(db, user, 'assistant_document', row.id, 'retry_queued')
    return view(row)


@router.delete('/{identifier}')
def remove(identifier: str, db: DB, user: Actor) -> dict:
    row = editable(db, user, identifier)
    if row.published_at:
        raise DomainError('AI_KNOWLEDGE_PUBLISHED', 'Документ опубликован в базе знаний', 409)
    row.status = 'removed'
    row.encrypted_fragments = None
    row.encrypted_search_index = None
    row.search_index_version = None
    row.version += 1
    audit(db, user, 'assistant_document', row.id, 'removed')
    return {'deleted': True}


@router.get('/{identifier}/download')
def download(identifier: str, db: DB, user: Actor) -> Response:
    row = db.get(AssistantDocument, identifier)
    if row is None or row.status != 'ready':
        raise DomainError('NOT_FOUND', 'Документ не найден или недоступен', 404)
    if not (row.published_at and can(db, user, 'catalog.read')):
        row = editable(db, user, identifier)
    content = verified_content(row.storage_key, row.sha256, row.size)
    audit(db, user, 'assistant_document', row.id, 'downloaded')
    return Response(content, media_type='application/octet-stream', headers={
        'Content-Disposition': f"attachment; filename*=UTF-8''{quote(row.name, safe='')}",
        'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'",
        'Cache-Control': 'private, no-store',
    })


class Publication(BaseModel):
    category: Literal['regulation', 'catalog', 'sds', 'coa', 'specification', 'template', 'other']
    supersedes_id: str | None = None


@router.get('/knowledge')
def knowledge_list(db: DB, user: Actor) -> dict:
    require_manager(user)
    return {'items': [view(row) for row in db.scalars(select(AssistantDocument).where(
        AssistantDocument.published_at.is_not(None)).order_by(AssistantDocument.published_at.desc()).limit(100))]}


@router.post('/{identifier}/publish')
def publish(identifier: str, body: Publication, db: DB, user: Actor) -> dict:
    require_manager(user)
    row = editable(db, user, identifier)
    if row.context_ref['scope'] != 'general' or row.status != 'ready' or row.published_at:
        raise DomainError('AI_KNOWLEDGE_STATE', 'Публикация доступна для проверенных файлов свободного диалога', 409)
    if body.supersedes_id:
        prior = db.scalar(select(AssistantDocument).where(AssistantDocument.id == body.supersedes_id,
            AssistantDocument.published_at.is_not(None), AssistantDocument.outdated.is_(False)).with_for_update())
        if prior is None or prior.category != body.category:
            raise DomainError('AI_KNOWLEDGE_VERSION', 'Проверьте предыдущую версию документа', 422)
        prior.outdated = True
        row.supersedes_id = prior.id
    row.category, row.published_at, row.published_by = body.category, utcnow(), user.id
    audit(db, user, 'assistant_document', row.id, 'knowledge_published', after={
        'category': body.category, 'supersedes_id': row.supersedes_id,
    })
    return view(row)


def spreadsheet_lines(data: bytes) -> Iterator[tuple[str, str]]:
    # Retain visible sheet/row coordinates and cached formula values without executing formulas.
    raw = load_workbook(io.BytesIO(data), read_only=True, data_only=False, keep_links=False)
    cached = load_workbook(io.BytesIO(data), read_only=True, data_only=True, keep_links=False)
    try:
        for sheet in raw.worksheets:
            if sheet.sheet_state != 'visible':
                continue
            if (sheet.max_column or 0) > 100 or (sheet.max_row or 0) > 1000:
                raise DomainError('AI_TABLE_LENGTH', 'Разделите таблицу: до 1000 строк и 100 столбцов на листе', 422)
            for number, (cells, cached_cells) in enumerate(zip(sheet.iter_rows(), cached[sheet.title].iter_rows(), strict=True), 1):
                if number > 1000 or len(cells) > 100:
                    raise DomainError('AI_TABLE_LENGTH', 'Разделите таблицу: до 1000 строк и 100 столбцов на листе', 422)
                values = []
                for cell, cached_cell in zip(cells, cached_cells, strict=True):
                    value = string_value(cell)
                    if cell.data_type == 'f':
                        value = f'{value} [сохранённое значение: {string_value(cached_cell) or "не рассчитано"}]'
                    values.append(value)
                if any(values):
                    yield f'Лист {sheet.title}, строка {number}', '\t'.join(values).rstrip()
    finally:
        raw.close()
        cached.close()


def _lines(data: bytes, name: str) -> Iterator[tuple[str, str]]:
    extension = Path(name).suffix.lower()
    if extension == '.pdf':
        with TemporaryDirectory(prefix='crm-ai-chat-') as directory:
            pdf = Path(directory) / 'source.pdf'
            pdf.write_bytes(data)
            count = pdf_page_count(pdf)
            if not 1 <= count <= MAX_PAGES:
                raise DomainError('AI_DOCUMENT_PAGES', f'Разделите PDF на файлы до {MAX_PAGES} страниц', 422)
            for page in range(1, count + 1):
                text, image = pdf_page_source(pdf, page)
                yield f'Страница {page}', recognize_table(image) if image is not None else text
    elif extension in {'.png', '.jpg', '.jpeg', '.webp'}:
        with Image.open(io.BytesIO(data)) as original:
            if original.width * original.height > 24_000_000:
                raise DomainError('AI_IMAGE_SIZE', 'Изображение больше 24 млн пикселей', 422)
            picture = original.convert('RGB')
            picture.thumbnail((3200, 3200))
            buffer = io.BytesIO()
            picture.save(buffer, format='PNG')
        yield 'Изображение · OCR', recognize_table(buffer.getvalue())
    elif extension == '.xlsx':
        yield from spreadsheet_lines(data)
    else:
        lines = docx_lines(data) if extension == '.docx' else data.decode('utf-8-sig').splitlines()
        for number, line in enumerate(lines, 1):
            yield f'Строка {number}', line


def extract(data: bytes, name: str, progress: Callable[[int], None] | None = None) -> list[dict[str, str]]:
    fragments: list[dict[str, str]] = []
    length = 0
    for location, text in _lines(data, name):
        text = text.strip('\r\n')
        if not text.strip():
            continue
        length += len(text) + len(location)
        if length > MAX_CHARS or len(fragments) > 4000:
            raise DomainError('AI_DOCUMENT_LENGTH', 'Документ слишком объёмный. Разделите его на части.', 422)
        for start in range(0, len(text), FRAGMENT_CHARS):
            fragments.append({'место': location, 'текст': text[start:start + FRAGMENT_CHARS]})
        if progress and fragments and len(fragments) % 10 == 0:
            progress(len(fragments))
    if not fragments:
        raise DomainError('AI_DOCUMENT_EMPTY', 'Не удалось извлечь текст из документа', 422)
    return fragments


def _fragments(row: AssistantDocument) -> list[dict[str, str]]:
    if row.encrypted_fragments is None:
        return []
    try:
        return json.loads(cipher().decrypt(row.encrypted_fragments.encode()))
    except (InvalidToken, ValueError, UnicodeError):
        logger.warning('Assistant document fragments could not be read')
        return []


def _search_index(row: AssistantDocument, fragments: list[dict[str, str]] | None = None) -> SearchIndex:
    if row.encrypted_search_index and row.search_index_version == INDEX_VERSION:
        try:
            return decode_index(cipher().decrypt(row.encrypted_search_index.encode()))
        except (InvalidToken, ValueError, TypeError, zlib.error):
            logger.warning('Assistant document index could not be read; using source fragments')
    return build_index(row.name, _fragments(row) if fragments is None else fragments)


def _reindex_one(db: Session) -> bool:
    """Backfill one old document per idle worker iteration, without rerunning OCR."""
    row = db.scalar(select(AssistantDocument).where(
        AssistantDocument.status == 'ready', AssistantDocument.encrypted_fragments.is_not(None),
        or_(AssistantDocument.search_index_version.is_(None), AssistantDocument.search_index_version != INDEX_VERSION,
            AssistantDocument.encrypted_search_index.is_(None)),
    ).order_by(AssistantDocument.created_at, AssistantDocument.id).limit(1).with_for_update(skip_locked=True))
    if row is None:
        return False
    index = build_index(row.name, _fragments(row))
    row.encrypted_search_index = cipher().encrypt(encode_index(index)).decode()
    row.search_index_version = INDEX_VERSION
    return True


def run_one(session_factory: sessionmaker[Session] = SessionLocal) -> bool:
    with session_factory.begin() as db:
        now = utcnow()
        row = db.scalar(select(AssistantDocument).where(AssistantDocument.status.in_(('queued', 'processing')),
            AssistantDocument.available_at <= now).order_by(AssistantDocument.available_at, AssistantDocument.id)
            .limit(1).with_for_update(skip_locked=True))
        if row is None:
            return _reindex_one(db)
        if row.attempts >= 3:
            row.status, row.error = 'failed', 'Обработка не завершилась после нескольких попыток'
            row.finished_at = now
            return True
        row.status, row.attempts, row.version = 'processing', row.attempts + 1, row.version + 1
        row.processed_fragments, row.started_at, row.finished_at = 0, now, None
        attempts = row.attempts
        row.available_at = now + timedelta(hours=2)
        identifier, version = row.id, row.version
        name, storage, digest, size = row.name, row.storage_key, row.sha256, row.size
        owner, ref, key = row.owner_id, row.context_ref, row.context_key
    status, error, encrypted = 'ready', None, None
    encrypted_index: str | None = None
    fragment_count = 0

    def progress(count: int) -> None:
        with session_factory.begin() as db:
            current = db.get(AssistantDocument, identifier)
            if current is None or current.version != version or current.status != 'processing':
                raise DomainError('AI_DOCUMENT_CANCELLED', 'Обработка отменена', 409)
            current.processed_fragments = count

    try:
        with session_factory() as db:
            user = db.get(User, owner)
            if user is None or not user.active:
                raise DomainError('AI_FORBIDDEN', 'Доступ к документу отозван', 403)
            require_assistant(user)
            if history_key(db, user, ConversationRef.model_validate(ref)) != key:
                raise DomainError('AI_FORBIDDEN', 'Доступ к документу отозван', 403)
        data = verified_content(storage, digest, size)
        if not scan_content(data):
            status, error = 'rejected', 'Файл заблокирован антивирусом'
        else:
            fragments = extract(data, name, progress)
            fragment_count = len(fragments)
            encrypted = cipher().encrypt(json.dumps(fragments, ensure_ascii=False).encode()).decode()
            encrypted_index = cipher().encrypt(encode_index(build_index(name, fragments))).decode()
    except DomainError as exc:
        status, error = ('queued' if exc.status >= 500 and attempts < 3 else 'failed'), exc.message[:320]
    except (OSError, RuntimeError) as exc:
        logger.warning('Attachment scanner unavailable (%s)', type(exc).__name__)
        status, error = ('queued' if attempts < 3 else 'failed'), 'Обработчик временно недоступен. Повторяем проверку.'
    except Exception as exc:
        logger.warning('Attachment processing failed (%s)', type(exc).__name__)
        status, error = 'failed', 'Не удалось проверить или прочитать файл. Повторите обработку.'
    with session_factory.begin() as db:
        row = db.scalar(select(AssistantDocument).where(AssistantDocument.id == identifier).with_for_update())
        if row is not None and row.version == version and row.status == 'processing':
            row.status, row.error, row.encrypted_fragments = status, error, encrypted
            row.encrypted_search_index = encrypted_index if status == 'ready' else None
            row.search_index_version = INDEX_VERSION if row.encrypted_search_index else None
            if status == 'queued':
                row.available_at = utcnow() + timedelta(seconds=30 * attempts)
            else:
                row.finished_at = utcnow()
                if status == 'ready':
                    row.processed_fragments = fragment_count
            audit(db, None, 'assistant_document', identifier, status)
    return True


def enrich_documents(db: Session, user: User, ref: ConversationRef, question: str, context: ChatContext) -> bool:
    # Only the encrypted search vectors are loaded during ranking. Full encrypted text is read for selected rows.
    documents = db.scalars(owned(db, user, ref).options(undefer(AssistantDocument.encrypted_search_index))
                           .order_by(AssistantDocument.created_at)).all() if ref.thread_id else []
    if documents:
        context.record['документы_диалога'] = [{'имя': row.name, 'статус': row.status} for row in documents]
    published: list[AssistantDocument] = []
    if (ref.scope != 'general' or context.mode == 'crm') and can(db, user, 'catalog.read'):
        published = list(db.scalars(select(AssistantDocument).options(undefer(AssistantDocument.encrypted_search_index)).where(
            AssistantDocument.published_at.is_not(None), AssistantDocument.outdated.is_(False),
            AssistantDocument.status == 'ready', AssistantDocument.encrypted_fragments.is_not(None))
            .order_by(AssistantDocument.published_at.desc()).limit(100)).all())
    for kind, rows in (('фрагменты_вложений', documents), ('фрагменты_базы_знаний', published)):
        indexes = [(row, _search_index(row)) for row in rows if row.status == 'ready']
        if not indexes:
            continue
        knowledge = kind == 'фрагменты_базы_знаний'
        ranker = SemanticRanker(question, (index for _, index in indexes))
        ranked: list[tuple[float, int, AssistantDocument]] = []
        for row, index in indexes:
            scored = sorted(enumerate(ranker.scores(index, strict=knowledge)), key=lambda item: (-item[1], item[0]))
            ranked.extend((score, position, row) for position, score in scored[:12 if knowledge else 100]
                          if score > 0 or not knowledge)
        if not ranked:
            continue
        ranked.sort(key=lambda item: (-item[0], item[1]))
        first = list({item[2].id: item for item in reversed(ranked)}.values())
        first.sort(key=lambda item: (-item[0], item[1]))
        first_positions = {(item[2].id, item[1]) for item in first}
        selected = []
        remaining = 6000 if knowledge else 14_000
        loaded: dict[str, list[dict[str, str]]] = {}
        for score, position, row in first + [item for item in ranked if (item[2].id, item[1]) not in first_positions]:
            if row.id not in loaded:
                loaded[row.id] = _fragments(row)
            fragments = loaded[row.id]
            if position >= len(fragments):
                continue
            fragment = fragments[position]
            cost = len(fragment['текст']) + 130
            if cost <= remaining:
                selected.append((score, position, row, fragment))
                remaining -= cost
            if len(selected) >= 100 or remaining <= 130:
                break
        selected.sort(key=lambda item: (item[2].created_at, item[2].id, item[1]))
        context.tables[kind] = []
        for _, _, row, fragment in selected:
            context.tables[kind].append({'документ': row.name, **fragment, 'источник': row.id,
                                         'проверен_сотрудником': bool(row.published_at)})
            source = AssistantChatSource(label=f'{row.name} · {fragment["место"]}',
                href=f'/api/v1/ai/chat/documents/{row.id}/download')
            if source not in context.sources:
                context.sources.append(source)
        if len(ranked) > len(selected):
            context.record['контекст_ограничен'] = True
    return bool(documents or context.tables.get('фрагменты_базы_знаний'))
