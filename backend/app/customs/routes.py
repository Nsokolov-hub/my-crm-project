"""Private broker dossier workflow, with explicit employee confirmation before release."""

from collections import Counter
from contextlib import suppress
from hashlib import sha256
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, File, Form, Header, UploadFile
from fastapi.responses import Response
from pydantic import Field, field_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.assistant.access import require_assistant
from app.assistant.web_search import safe_result
from app.communication.attachments import protect_upload_source, upload_maximum
from app.communication.files import safe_path, store_quarantine, validate_upload
from app.core.db import DB, utcnow
from app.core.errors import DomainError
from app.core.models import User
from app.core.schemas import Input
from app.core.security import Actor, can, require_permission
from app.core.service import audit, check_version, replayable
from app.customs.data import (
    BASIC_COLUMNS,
    CRITICAL_FIELDS,
    FIELDS,
    MAX_ROWS,
    evidence,
    initial_row,
    text_value,
    validate_fields,
)
from app.customs.exports import render_export
from app.customs.models import CustomsBatch, CustomsRow
from app.customs.origins import choices, from_crm, require_access

router = APIRouter(prefix='/ai/customs', tags=['customs'], dependencies=[Depends(require_assistant)])
SourceKind = Literal['request', 'quote', 'order', 'wave', 'product']
Idempotency = Annotated[str | None, Header(alias='Idempotency-Key')]


def clean_fields(values: dict[str, str]) -> dict[str, str]:
    if set(values) - FIELDS.keys():
        raise ValueError('Неизвестное поле таможенного описания.')
    return {key: text_value(value) for key, value in values.items()}


def columns_for(values: list[str] | None) -> list[str]:
    columns = values if values is not None else BASIC_COLUMNS
    if not columns or len(set(columns)) != len(columns) or set(columns) - FIELDS.keys():
        raise ValueError('Выберите уникальные поля шаблона.')
    return list(dict.fromkeys(['row_number', *columns]))


class CreateBatch(Input):
    title: str = Field(min_length=1, max_length=250)
    source_kind: SourceKind | Literal['manual'] = 'manual'
    source_ids: list[str] = Field(default_factory=list, max_length=100)
    rows: list[dict[str, str]] = Field(default_factory=list, max_length=MAX_ROWS)
    columns: list[str] | None = None

    @field_validator('rows')
    @classmethod
    def inputs(cls, rows: list[dict[str, str]]) -> list[dict[str, str]]:
        return [clean_fields(row) for row in rows]

    @field_validator('columns')
    @classmethod
    def check_columns(cls, value: list[str] | None) -> list[str]:
        return columns_for(value)


class RowEdit(Input):
    version: int = Field(ge=1)
    fields: dict[str, str] = Field(default_factory=dict)
    accept: list[int] = Field(default_factory=list, max_length=100)
    source_label: str | None = Field(default=None, max_length=500)
    source_url: str | None = Field(default=None, max_length=2000)
    reason: str | None = Field(default=None, max_length=2000)
    action: Literal['save', 'review', 'reopen'] = 'save'

    @field_validator('fields')
    @classmethod
    def inputs(cls, value: dict[str, str]) -> dict[str, str]:
        return clean_fields(value)

    @field_validator('source_url')
    @classmethod
    def url(cls, value: str | None) -> str | None:
        if value and safe_result(value) != value:
            raise ValueError('Укажите публичную ссылку HTTP или HTTPS без авторизации.')
        return value


class BatchCommand(Input):
    version: int = Field(ge=1)
    action: Literal['check', 'cancel', 'accept_confirmed', 'ready', 'sent', 'rework', 'retry_import', 'template']
    row_ids: list[str] = Field(default_factory=list, max_length=MAX_ROWS)
    external_search: bool = False
    columns: list[str] | None = None
    reason: str | None = Field(default=None, max_length=2000)

    @field_validator('columns')
    @classmethod
    def check_columns(cls, value: list[str] | None) -> list[str] | None:
        return columns_for(value) if value is not None else None


class AppendRows(Input):
    version: int = Field(ge=1)
    rows: list[dict[str, str]] = Field(min_length=1, max_length=MAX_ROWS)

    @field_validator('rows')
    @classmethod
    def inputs(cls, value: list[dict[str, str]]) -> list[dict[str, str]]:
        return [clean_fields(row) for row in value]


def get_batch(db: Session, user: User, batch_id: str, *, locked: bool = False) -> CustomsBatch:
    statement = select(CustomsBatch).where(CustomsBatch.id == batch_id, CustomsBatch.owner_id == user.id)
    if locked:
        statement = statement.with_for_update()
    batch = db.scalar(statement)
    if batch is None:
        raise DomainError('NOT_FOUND', 'Комплект не найден или недоступен.', 404)
    require_access(db, user, batch)
    return batch


def rows_for(db: Session, batch: CustomsBatch) -> list[CustomsRow]:
    return list(db.scalars(select(CustomsRow).where(CustomsRow.batch_id == batch.id).order_by(CustomsRow.position)))


def row_view(row: CustomsRow) -> dict[str, Any]:
    return {'id': row.id, 'version': row.version, 'position': row.position, 'fields': row.fields, 'original': row.original,
            'sources': row.sources, 'issues': row.issues, 'suggestions': row.suggestions, 'history': row.history,
            'review_status': row.review_status, 'reviewer_id': row.reviewer_id, 'reviewed_at': row.reviewed_at,
            'check_status': row.check_status, 'resolution': row.resolution}


def batch_view(batch: CustomsBatch, rows: list[CustomsRow], *, detail: bool = False) -> dict[str, Any]:
    counts = Counter(row.check_status for row in rows)
    reviewed = sum(row.review_status == 'reviewed' for row in rows)
    conflicts = sum(any(i['severity'] == 'conflict' for i in row.issues) and row.review_status != 'reviewed' for row in rows)
    if batch.import_status in ('queued', 'processing') or counts['queued'] + counts['processing']:
        status = 'processing'
    elif batch.import_status == 'failed':
        status = 'import_failed'
    elif batch.stage != 'draft':
        status = batch.stage
    elif rows and reviewed == len(rows):
        status = 'reviewed'
    elif counts['completed'] + counts['failed'] or reviewed:
        status = 'review_required'
    else:
        status = 'draft'
    result = {'id': batch.id, 'title': batch.title, 'version': batch.version, 'created_at': batch.created_at,
              'status': status, 'stage': batch.stage, 'origin': batch.origin, 'columns': batch.columns,
              'import_status': batch.import_status, 'import_error': batch.import_error,
              'source_filename': batch.source_file.get('name') if batch.source_file else None,
              'total': len(rows), 'reviewed': reviewed, 'conflicts': conflicts, 'queued': counts['queued'],
              'processing': counts['processing'], 'checked': counts['completed'], 'failed': counts['failed']}
    if detail:
        result.update(rows=[row_view(row) for row in rows], field_labels=FIELDS)
    return result


def manual_rows(rows: list[dict[str, str]], start: int = 0) -> list[dict[str, Any]]:
    return [{'fields': {'row_number': str(i), **{key: value for key, value in fields.items() if value}},
             'original': {'label': 'Введено сотрудником', 'row': i}} for i, fields in enumerate(rows, start + 1)]


def add_rows(db: Session, batch: CustomsBatch, data: list[dict[str, Any]], start: int = 0) -> list[CustomsRow]:
    rows = [CustomsRow(batch_id=batch.id, position=i, **initial_row(item['fields'], item['original']))
            for i, item in enumerate(data, start + 1)]
    db.add_all(rows)
    db.flush()
    return rows


@router.get('/sources')
def source_choices(db: DB, user: Actor, kind: SourceKind, q: str = '') -> dict[str, Any]:
    require_access(db, user)
    items = choices(db, user, kind, q[:200])
    return {'items': items, 'total': len(items), 'page': 1, 'page_size': 100}


@router.get('')
def batches(db: DB, user: Actor, page: int = 1) -> dict[str, Any]:
    require_access(db, user)
    if page < 1:
        raise DomainError('PAGE', 'Проверьте номер страницы.')
    result = []
    records = list(db.scalars(select(CustomsBatch).where(CustomsBatch.owner_id == user.id)
        .order_by(CustomsBatch.created_at.desc(), CustomsBatch.id).offset((page-1)*30).limit(31)))
    for batch in records[:30]:
        try:
            require_access(db, user, batch)
        except DomainError:
            continue
        result.append(batch_view(batch, rows_for(db, batch)))
    return {'items': result, 'has_more': len(records) > 30}


@router.post('')
def create(body: CreateBatch, db: DB, user: Actor, key: Idempotency = None) -> dict[str, Any]:
    require_access(db, user)
    request_ids: list[str]
    if body.source_kind == 'manual':
        if body.source_ids or not body.rows:
            raise DomainError('CUSTOMS_SOURCE', 'Добавьте хотя бы одну исходную строку.')
        data, request_ids = manual_rows(body.rows), []
    else:
        if not body.source_ids or len(body.source_ids) != len(set(body.source_ids)) or body.rows:
            raise DomainError('CUSTOMS_SOURCE', 'Выберите один или несколько уникальных источников CRM.')
        data, request_ids = from_crm(db, user, body.source_kind, body.source_ids)
    if not data or len(data) > MAX_ROWS:
        raise DomainError('CUSTOMS_ROW_COUNT', 'В комплекте должно быть от 1 до 1000 позиций.')

    def operation() -> dict[str, Any]:
        batch = CustomsBatch(owner_id=user.id, title=body.title, columns=columns_for(body.columns), request_ids=request_ids,
                             origin={'kind': body.source_kind, 'ids': body.source_ids})
        db.add(batch)
        db.flush()
        rows = add_rows(db, batch, data)
        audit(db, user, 'customs_batch', batch.id, 'created', after={'origin': batch.origin, 'row_count': len(rows)})
        return batch_view(batch, rows, detail=True)

    return replayable(db, user, key, 'customs:create', body.model_dump(mode='json'), operation)


@router.post('/import')
def import_dossier(db: DB, user: Actor, title: Annotated[str, Form(min_length=1, max_length=250)],
                   file: Annotated[UploadFile, File()], key: Idempotency = None) -> dict[str, Any]:
    require_access(db, user)
    require_permission(db, user, 'files.upload')
    maximum = min(upload_maximum(db), 25 * 1024 * 1024)
    content = file.file.read(maximum + 1)
    if not content or len(content) > maximum:
        raise DomainError('CUSTOMS_FILE_SIZE', 'Проверьте размер файла (до 25 МиБ).', 413)
    name, mime = validate_upload(file.filename or '', file.content_type, content)
    if Path(name).suffix.lower() not in ('.xlsx', '.docx', '.pdf', '.csv'):
        raise DomainError('CUSTOMS_FILE_TYPE', 'Выберите XLSX, DOCX, PDF или CSV.')
    checksum = sha256(content).hexdigest()

    def operation() -> dict[str, Any]:
        protect_upload_source(db, checksum, 'general', 'author_id', user.id)
        storage, digest = store_quarantine(content)
        try:
            batch = CustomsBatch(owner_id=user.id, title=title.strip(), columns=list(BASIC_COLUMNS), request_ids=[],
                origin={'kind': 'file'}, import_status='queued', import_available_at=utcnow(),
                source_file={'name': name, 'mime': mime, 'size': len(content), 'sha256': digest, 'storage_key': storage})
            db.add(batch)
            db.flush()
            audit(db, user, 'customs_batch', batch.id, 'import_queued', after={'filename': name, 'sha256': digest})
            return batch_view(batch, [])
        except Exception:
            with suppress(OSError):
                safe_path(storage).unlink(missing_ok=True)
            raise

    return replayable(db, user, key, 'customs:import', {'title': title, 'name': name, 'sha256': checksum}, operation)


@router.get('/{batch_id}')
def detail(batch_id: str, db: DB, user: Actor) -> dict[str, Any]:
    batch = get_batch(db, user, batch_id)
    return batch_view(batch, rows_for(db, batch), detail=True)


@router.post('/{batch_id}/rows')
def append(batch_id: str, body: AppendRows, db: DB, user: Actor, key: Idempotency = None) -> dict[str, Any]:
    batch = get_batch(db, user, batch_id, locked=True)

    def operation() -> dict[str, Any]:
        check_version(batch, body.version)
        rows = rows_for(db, batch)
        if batch.import_status != 'completed' or batch.stage == 'sent' or len(rows) + len(body.rows) > MAX_ROWS:
            raise DomainError('CUSTOMS_ROW_COUNT', 'В этот комплект нельзя добавить позиции.')
        rows += add_rows(db, batch, manual_rows(body.rows, len(rows)), len(rows))
        batch.stage = 'draft'
        batch.version += 1
        audit(db, user, 'customs_batch', batch.id, 'rows_added', after={'count': len(body.rows)})
        return batch_view(batch, rows, detail=True)

    return replayable(db, user, key, f'customs:append:{batch_id}', body.model_dump(), operation)


def review_allowed(db: Session, user: User) -> None:
    if not any(can(db, user, right) for right in ('catalog.write', 'procurement.write', 'approvals.decide')):
        raise DomainError('FORBIDDEN', 'Для подтверждения сведений требуется право закупки, номенклатуры или согласования.', 403)


def edit_row(db: Session, user: User, batch: CustomsBatch, row: CustomsRow, body: RowEdit) -> dict[str, Any]:
    check_version(row, body.version)
    if batch.stage == 'sent' or row.check_status in ('queued', 'processing'):
        raise DomainError('CUSTOMS_BUSY', 'Дождитесь проверки или верните комплект в доработку.', 409)
    if row.review_status == 'reviewed' and body.action != 'reopen':
        raise DomainError('CUSTOMS_REVIEWED', 'Сначала откройте позицию для повторной проверки.', 409)
    fields, sources = dict(row.fields), list(row.sources)
    changes: dict[str, str] = dict(body.fields)
    accepted: dict[str, dict[str, Any]] = {}
    for index in body.accept:
        if index < 0 or index >= len(row.suggestions):
            raise DomainError('CUSTOMS_SUGGESTION', 'Предложение устарело. Откройте позицию заново.', 409)
        suggestion = row.suggestions[index]
        field = suggestion['field']
        if field in changes and changes[field] != suggestion['value']:
            raise DomainError('CUSTOMS_SUGGESTION', 'Выберите один вариант значения поля.')
        changes[field] = suggestion['value']
        accepted[field] = {**suggestion['source'], 'kind': 'accepted_' + suggestion['source']['kind']}
    changes.pop('row_number', None)
    changed = {k for k, v in changes.items() if v != fields.get(k, '')}
    before = {k: fields.get(k) for k in changed}
    fields.update(changes)
    fields = {k: v for k, v in fields.items() if v}
    if changed:
        sources = [{**s, 'fields': [k for k in s.get('fields', []) if k not in changed]} for s in sources]
        sources = [s for s in sources if s.get('fields') or s.get('kind') in ('search', 'reference', 'input')]
    for source in accepted.values():
        sources.append(source)
    # Add supporting documentation also when it confirms unchanged values.
    if body.source_label or body.source_url:
        evidenced = list(changes) if changes else [k for k in fields if k != 'row_number']
        sources.append(evidence(body.source_label or 'Источник сотрудника', kind='employee', url=body.source_url,
                                fields=evidenced, details=body.reason))
    static_issues = validate_fields(fields, row.original)
    # Findings for an edited identity must be rechecked. Do not retain obsolete search suggestions.
    if changed:
        row.suggestions = []
        row.check_status = 'idle'
    unresolved = [i for i in row.issues if i['code'] not in {x['code'] for x in validate_fields(row.fields, row.original)}
                  and (i.get('field') not in changed or i['severity'] in ('conflict', 'warning'))]
    issues = [*static_issues, *unresolved]
    if body.action == 'review':
        review_allowed(db, user)
        required = [i for i in issues if i['severity'] in ('missing', 'conflict')]
        warnings = [i for i in issues if i['severity'] == 'warning']
        sourced = {key for source in sources for key in source.get('fields', []) if source.get('kind') not in ('search', 'reference')}
        unproven = sorted(k for k in CRITICAL_FIELDS if fields.get(k) and k not in sourced)
        if unproven:
            raise DomainError('CUSTOMS_EVIDENCE', 'Укажите источник для полей: ' + ', '.join(FIELDS[k] for k in unproven))
        if required and (not body.reason or not can(db, user, 'approvals.decide')):
            raise DomainError('CUSTOMS_CONFLICTS', 'Устраните пропуски и противоречия либо получите согласование руководителя с обоснованием.')
        if warnings and not body.reason:
            raise DomainError('CUSTOMS_WARNINGS', 'Опишите, как проверены предупреждения и исходный документ.')
        row.review_status = 'reviewed'
        row.reviewer_id = user.id
        row.reviewed_at = utcnow()
        row.resolution = body.reason
    elif body.action == 'reopen':
        row.review_status = 'draft'
        row.reviewer_id = None
        row.reviewed_at = None
        row.resolution = None
    row.fields, row.sources, row.issues = fields, sources, issues
    row.history = [*row.history, {'at': utcnow().isoformat(), 'actor_id': user.id, 'action': body.action,
                    'before': before, 'after': {k: fields.get(k) for k in changed}, 'reason': body.reason}]
    row.version += 1
    batch.stage = 'draft'
    batch.version += 1
    audit(db, user, 'customs_row', row.id, body.action, before=before,
          after={'batch_id': batch.id, 'fields': {k: fields.get(k) for k in changed}, 'review_status': row.review_status}, reason=body.reason)
    return row_view(row)


@router.post('/{batch_id}/rows/{row_id}')
def change_row(batch_id: str, row_id: str, body: RowEdit, db: DB, user: Actor,
               key: Idempotency = None) -> dict[str, Any]:
    batch = get_batch(db, user, batch_id, locked=True)
    row = db.scalar(select(CustomsRow).where(CustomsRow.id == row_id, CustomsRow.batch_id == batch.id).with_for_update())
    if row is None:
        raise DomainError('NOT_FOUND', 'Позиция не найдена или недоступна.', 404)
    return replayable(db, user, key, f'customs:row:{row_id}', body.model_dump(), lambda: edit_row(db, user, batch, row, body))


@router.post('/{batch_id}/command')
def command(batch_id: str, body: BatchCommand, db: DB, user: Actor, key: Idempotency = None) -> dict[str, Any]:
    batch = get_batch(db, user, batch_id, locked=True)

    def operation() -> dict[str, Any]:
        check_version(batch, body.version)
        rows = list(db.scalars(select(CustomsRow).where(CustomsRow.batch_id == batch.id).order_by(CustomsRow.position).with_for_update()))
        selected = [row for row in rows if not body.row_ids or row.id in body.row_ids]
        if body.row_ids and len(selected) != len(set(body.row_ids)):
            raise DomainError('NOT_FOUND', 'Часть позиций не найдена или недоступна.', 404)
        if body.action == 'retry_import':
            if batch.import_status != 'failed' or rows or not batch.source_file:
                raise DomainError('CUSTOMS_IMPORT_STATE', 'Повторный импорт сейчас недоступен.', 409)
            batch.import_status, batch.import_attempts, batch.import_error = 'queued', 0, None
            batch.import_available_at = utcnow()
        elif body.action == 'rework':
            review_allowed(db, user)
            if not body.reason:
                raise DomainError('CUSTOMS_REASON', 'Укажите причину доработки.')
            batch.stage = 'rework'
        elif body.action == 'cancel':
            for row in selected:
                if row.check_status in ('queued', 'processing'):
                    row.check_status, row.available_at = 'idle', None
                    row.version += 1
        elif batch.import_status != 'completed' or batch.stage == 'sent':
            raise DomainError('CUSTOMS_BUSY', 'Дождитесь импорта или верните комплект в доработку.', 409)
        elif body.action == 'check':
            for row in selected:
                if row.review_status == 'reviewed' or row.check_status in ('queued', 'processing'):
                    continue
                row.check_status, row.attempts = 'queued', 0
                row.available_at, row.external_search = utcnow(), body.external_search
                row.version += 1
            batch.stage = 'draft'
        elif body.action == 'accept_confirmed':
            for row in selected:
                if row.review_status == 'reviewed' or row.check_status != 'completed':
                    continue
                conflicts = {issue['field'] for issue in row.issues if issue['severity'] == 'conflict'}
                candidates: dict[str, list[int]] = {}
                for index, suggestion in enumerate(row.suggestions):
                    field, source = suggestion['field'], suggestion['source']
                    if (not row.fields.get(field) and field not in conflicts and source.get('scope') == 'product'
                            and source.get('kind') in ('crm', 'reviewed')):
                        candidates.setdefault(field, []).append(index)
                accepted = [indices[0] for indices in candidates.values()
                            if len({row.suggestions[index]['value'] for index in indices}) == 1]
                if accepted:
                    edit_row(db, user, batch, row, RowEdit(version=row.version, accept=accepted, action='save'))
        elif body.action == 'template':
            if body.columns is None:
                raise DomainError('CUSTOMS_COLUMNS', 'Выберите поля документа.')
            batch.columns = body.columns
        elif body.action in ('ready', 'sent'):
            review_allowed(db, user)
            if not rows or any(row.review_status != 'reviewed' or row.check_status in ('queued', 'processing') for row in rows):
                raise DomainError('CUSTOMS_REVIEW_REQUIRED', 'Все позиции должны быть проверены сотрудником.', 409)
            if body.action == 'sent' and batch.stage != 'ready':
                raise DomainError('CUSTOMS_NOT_READY', 'Сначала подтвердите готовность комплекта.', 409)
            batch.stage = body.action
        batch.version += 1
        audit(db, user, 'customs_batch', batch.id, body.action, after={'selected': len(selected), 'stage': batch.stage}, reason=body.reason)
        return batch_view(batch, rows, detail=True)

    return replayable(db, user, key, f'customs:command:{batch_id}', body.model_dump(), operation)


@router.get('/{batch_id}/questions')
def supplier_questions(batch_id: str, db: DB, user: Actor, row_ids: str = '') -> dict:
    batch = get_batch(db, user, batch_id)
    rows = rows_for(db, batch)
    if row_ids:
        wanted = set(row_ids.split(','))
        rows = [row for row in rows if row.id in wanted]
        if len(rows) != len(wanted):
            raise DomainError('NOT_FOUND', 'Часть позиций не найдена или недоступна.', 404)
    questions = []
    for row in rows:
        if row.review_status == 'reviewed':
            continue
        needed = list(dict.fromkeys(issue['message'] for issue in row.issues
                                    if issue['severity'] in ('missing', 'conflict', 'warning') or issue['code'] == 'NO_IMAGE'))
        if needed:
            heading = f"{row.fields.get('row_number', row.position)}. {row.fields.get('name_ru') or row.fields.get('name_en') or 'Товар'}"
            if row.fields.get('article'):
                heading += f" (артикул {row.fields['article']})"
            questions.append(heading + '\n' + '\n'.join('— ' + item for item in needed))
    text = 'Добрый день! Просим уточнить характеристики продукции и предоставить подтверждающие документы по следующим позициям:\n\n' + '\n\n'.join(questions) if questions else 'Для выбранных позиций нет открытых вопросов.'
    return {'text': text, 'positions': len(questions)}


@router.get('/{batch_id}/export/{format}')
def export(batch_id: str, format: Literal['xlsx', 'docx', 'csv'], db: DB, user: Actor,
           row_ids: str = '') -> Response:
    batch = get_batch(db, user, batch_id)
    require_permission(db, user, 'exports.download')
    rows = rows_for(db, batch)
    if row_ids:
        wanted = set(row_ids.split(','))
        rows = [row for row in rows if row.id in wanted]
        if len(rows) != len(wanted):
            raise DomainError('NOT_FOUND', 'Часть позиций не найдена или недоступна.', 404)
    if batch.import_status != 'completed' or not rows:
        raise DomainError('CUSTOMS_EXPORT', 'Сначала дождитесь импорта.', 409)
    data, media_type = render_export(batch, rows, format)
    audit(db, user, 'customs_batch', batch.id, 'export', after={'format': format, 'rows': len(rows), 'stage': batch.stage})
    return Response(content=data, media_type=media_type, headers={'Content-Disposition': f'attachment; filename="customs.{format}"'})
