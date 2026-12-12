"""Attaching files to CRM objects and handing them out: the file endpoints and other domains use it."""

import hashlib
import io
import re
import zipfile
from collections.abc import Iterable
from contextlib import suppress
from pathlib import Path
from urllib.parse import quote

from fastapi import UploadFile
from fastapi.responses import Response, StreamingResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.communication.access import ENTITY_COLUMNS, FILE_PERMISSIONS, check_entity, check_file, file_view
from app.communication.files import (
    safe_path,
    store_quarantine,
    upload_name,
    validate_upload,
    verified_content,
)
from app.communication.models import FileRecord
from app.communication.voice import VOICE_MAX_SIZE, VOICE_MEDIA_TYPES, VOICE_TYPES
from app.core.config import settings
from app.core.errors import DomainError
from app.core.models import AppSetting, OutboxEvent, User
from app.core.security import require_permission
from app.core.service import advisory, audit, idem


def upload_maximum(db: Session) -> int:
    policy = db.scalar(select(AppSetting).where(AppSetting.key == 'file_policy', AppSetting.status == 'published'))
    if policy and isinstance(policy.value.get('max_file_size'), int):
        return max(1024, min(100 * 1024 * 1024, policy.value['max_file_size']))
    return settings.max_file_size


def protect_upload_source(db: Session, checksum: str, classification: str, column: str, entity_id: str) -> None:
    advisory(db, f'file-hash:{checksum}')
    # Copies keep all original access boundaries. Known uploads are referenced in place, never reclassified.
    for original in db.scalars(select(FileRecord).where(FileRecord.sha256 == checksum)):
        if original.classification != 'general' and original.classification != classification:
            raise DomainError('FILE_CLASSIFICATION_DOWNGRADE', 'Используйте ссылку на исходный финансовый файл', 422, 'file')
        if (original.classification != 'general' or original.chat_id) and (
                original.classification != classification or getattr(original, column) != entity_id):
            raise DomainError('FILE_SOURCE_PROTECTED', 'Копия защищённого файла сохраняет исходные права. Прикрепите ссылку.', 422, 'file')


def register_file(db: Session, user: User, filename: str, media_type: str, content: bytes,
                  classification: str = 'general', **fields) -> FileRecord:
    key, digest = store_quarantine(content)
    try:
        row = FileRecord(name=filename, media_type=media_type, size=len(content), sha256=digest,
                         storage_key=key, author_id=user.id, classification=classification, **fields)
        db.add(row)
        db.flush()
        db.add(OutboxEvent(event_key=f'file-scan:{row.id}', kind='file.scan', payload={'file_id': row.id}))
        audit(db, user, 'file', row.id, 'uploaded', after={'classification': classification, 'sha256': digest, 'size': row.size})
    except Exception:
        with suppress(OSError):
            safe_path(key).unlink(missing_ok=True)
        raise
    return row


def attach_file(db: Session, user: User, upload: UploadFile, entity_type: str, entity_id: str,
                classification: str = 'general', idempotency_key: str | None = None,
                *, voice_duration_seconds: int | None = None) -> dict:
    """Quarantine an upload for the object and queue its virus scan; repeats with the same key are replayed."""
    require_permission(db, user, 'files.upload')
    source = check_entity(db, user, entity_type, entity_id)
    if classification not in ('general', *FILE_PERMISSIONS):
        raise DomainError('FILE_CLASSIFICATION_INVALID', 'Выберите допустимую категорию доступа', 422, 'classification')
    mandatory = {'quote': 'purchase', 'calculation': 'calculation'}.get(entity_type)
    if mandatory and classification != mandatory:
        raise DomainError('FILE_CLASSIFICATION_REQUIRED', 'Файл наследует финансовую категорию исходного объекта', 422, 'classification')
    if permission := FILE_PERMISSIONS.get(classification):
        source_request_id = entity_id if entity_type == 'request' else getattr(source, 'request_id', None)
        require_permission(db, user, permission, source_request_id)
    maximum = upload_maximum(db)
    if Path(upload_name(upload.filename or '')).suffix.lower() in VOICE_TYPES:
        maximum = min(maximum, VOICE_MAX_SIZE)
    content = upload.file.read(maximum + 1)
    if not content:
        raise DomainError('FILE_EMPTY', 'Файл пуст', 422, 'file')
    if len(content) > maximum:
        raise DomainError('FILE_TOO_LARGE', f'Максимальный размер файла — {maximum // (1024 * 1024)} МБ', 413, 'file')
    filename, media_type = validate_upload(
        upload.filename or '', upload.content_type, content,
        allow_voice=entity_type == 'chat' and classification == 'general',
    )
    if voice_duration_seconds is not None and media_type not in VOICE_MEDIA_TYPES:
        raise DomainError('VOICE_DURATION_INVALID', 'Длительность доступна только для голосовой записи', 422,
                          'voice_duration_seconds')
    checksum = hashlib.sha256(content).hexdigest()

    def operation():
        column = ENTITY_COLUMNS[entity_type]
        protect_upload_source(db, checksum, classification, column, entity_id)
        row = register_file(db, user, filename, media_type, content, classification,
                            voice_duration_seconds=voice_duration_seconds, **{column: entity_id})
        return file_view(row)
    payload: dict[str, str | int] = {'entity_type': entity_type, 'entity_id': entity_id, 'classification': classification,
                                    'name': filename, 'sha256': checksum}
    if voice_duration_seconds is not None:
        payload['voice_duration_seconds'] = voice_duration_seconds
    saved = idem(db, user, idempotency_key, 'file:upload', payload, operation)
    return file_view(check_file(db, user, saved['id']))


def file_download(db: Session, user: User, file_id: str, *, audit_chat_id: str | None = None) -> StreamingResponse:
    """A checked, clean file as an attachment the browser cannot render or sniff."""
    row, content = downloadable(db, user, file_id, audit_chat_id=audit_chat_id)
    return attachment_response(row, content)


def attachment_response(row: FileRecord, content: bytes) -> StreamingResponse:
    return StreamingResponse(io.BytesIO(content), media_type='application/octet-stream', headers={
        'Content-Disposition': f"attachment; filename*=UTF-8''{quote(row.name, safe='')}",
        'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'",
        'Cache-Control': 'private, no-store', 'Content-Length': str(len(content))})


def _audio_range(value: str, length: int) -> tuple[int, int] | None:
    match = re.fullmatch(r'bytes=(\d{0,12})-(\d{0,12})', value, flags=re.ASCII)
    if not match:
        return None
    first, last = match.groups()
    if not first:
        suffix = int(last or 0)
        return (max(0, length - suffix), length - 1) if suffix else None
    start = int(first)
    end = min(length - 1, int(last)) if last else length - 1
    return (start, end) if start <= end else None


def voice_playback(db: Session, user: User, file_id: str, byte_range: str | None,
                   *, audit_chat_id: str | None = None) -> Response:
    """Serve a clean chat recording, including browser seek requests."""
    row = check_file(db, user, file_id, audit_chat_id=audit_chat_id)
    if not row.chat_id or row.classification != 'general' or row.media_type not in VOICE_MEDIA_TYPES:
        raise DomainError('NOT_FOUND', 'Голосовое сообщение не найдено', 404)
    if row.status != 'clean':
        raise DomainError('FILE_NOT_READY', 'Голосовое сообщение доступно только после проверки файла', 409)
    headers = {
        'Accept-Ranges': 'bytes', 'Content-Disposition': 'inline',
        'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'",
        'Cache-Control': 'private, no-store',
    }
    if byte_range is None:
        content = verified_content(row.storage_key, row.sha256, row.size)
        return Response(content, media_type=row.media_type, headers=headers)
    selection = _audio_range(byte_range, row.size)
    if not selection:
        return Response(status_code=416, headers={**headers, 'Content-Range': f'bytes */{row.size}'})
    start, end = selection
    content = verified_content(row.storage_key, row.sha256, row.size)
    return Response(content[start:end + 1], status_code=206, media_type=row.media_type,
                    headers={**headers, 'Content-Range': f'bytes {start}-{end}/{row.size}'})


ARCHIVE_LIMIT = 300 * 1024 * 1024


def files_archive(db: Session, user: User, file_ids: list[str], name: str) -> StreamingResponse:
    """Several clean files as one zip archive.

    Business remark of 22 October 2026: certificates, usually 5–10 PDF files, are forwarded to the client as one
    archive. Every file passes the same access and download checks as when it is downloaded alone.
    """
    ids = list(dict.fromkeys(value.strip() for value in file_ids if value.strip()))
    if not ids or len(ids) > 100:
        raise DomainError('FILES_REQUIRED', 'Выберите от 1 до 100 проверенных файлов', 422, 'ids')
    return archive_response((downloadable(db, user, file_id) for file_id in ids), name)


def archive_response(files: Iterable[tuple[FileRecord, bytes]], name: str) -> StreamingResponse:
    buffer, names, total = io.BytesIO(), set(), 0
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as archive:
        for row, content in files:
            total += len(content)
            if total > ARCHIVE_LIMIT:
                raise DomainError('ARCHIVE_TOO_LARGE', 'Выбранные файлы больше 300 МБ. Скачайте их частями', 413, 'ids')
            stem, suffix = Path(row.name).stem, Path(row.name).suffix
            entry, number = row.name, 1
            while entry.casefold() in names:
                number += 1
                entry = f'{stem} ({number}){suffix}'
            names.add(entry.casefold())
            archive.writestr(entry, content)
    title = re.sub(r'[\\/:*?"<>|\x00-\x1f]', ' ', name).strip()[:120] or 'Вложения'
    data = buffer.getvalue()
    return StreamingResponse(io.BytesIO(data), media_type='application/zip', headers={
        'Content-Disposition': f"attachment; filename=\"files.zip\"; filename*=UTF-8''{quote(title + '.zip', safe='')}",
        'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Content-Length': str(len(data))})


def downloadable(db: Session, user: User, file_id: str, *, audit_chat_id: str | None = None) -> tuple[FileRecord, bytes]:
    """A file the user may download, after its virus check, with its verified content; the download is audited."""
    row = check_file(db, user, file_id, audit_chat_id=audit_chat_id)
    if row.certificate_article_key is not None:
        require_permission(db, user, 'exports.download')
    elif not (audit_chat_id and row.chat_id == audit_chat_id and row.classification == 'general'):
        request_id = row.request_id
        if not request_id:
            entity_type, source_id = next(
                (kind, getattr(row, column)) for kind, column in ENTITY_COLUMNS.items() if getattr(row, column)
            )
            source = check_entity(db, user, entity_type, source_id)
            request_id = getattr(source, 'request_id', None)
        require_permission(db, user, 'exports.download', request_id)
    return row, verified_download(db, user, row)


def verified_download(db: Session, user: User, row: FileRecord) -> bytes:
    if row.status != 'clean':
        raise DomainError('FILE_NOT_READY', 'Скачивание доступно только после успешной проверки файла', 409)
    content = verified_content(row.storage_key, row.sha256, row.size)
    audit(db, user, 'file', row.id, 'downloaded', after={'sha256': row.sha256})
    return content
