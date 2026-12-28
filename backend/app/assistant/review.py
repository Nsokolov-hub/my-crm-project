"""Shared, versioned review for a single file. Posting creates the quote in the same transaction."""

import re
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Header
from pydantic import Field, ValidationError
from sqlalchemy import select

from app.assistant.access import check_procurement
from app.assistant.catalog import prepare_catalog
from app.assistant.data import prepare_quote_comparison
from app.assistant.models import QuoteAnalysis, QuoteAnalysisFile
from app.communication.models import FileRecord
from app.core.db import DB, utcnow
from app.core.errors import DomainError
from app.core.schemas import Input
from app.core.security import Actor, client_predicate
from app.core.service import audit, check_version, replayable
from app.crm.models import Counterparty
from app.crm.quotes import record_quote_sheet
from app.crm.schemas import QuoteSheetInput

router = APIRouter()
Identifier = Annotated[str, Field(max_length=64)]
Text = Annotated[str, Field(max_length=700)]


class OfferDetails(Input):
    article: Text = ''
    supplier_article: Text = ''
    manufacturer: Text = ''
    name_ru: Text = ''
    purity: Annotated[str, Field(max_length=200)] = ''
    notes: Text = ''
    product_group: Text = ''
    storage_temperature: Text = ''
    transport_hazard: Text = ''
    name: Text = ''
    cas: Text = ''
    packaging: Text = ''


class ReviewItem(Input):
    source_index: int | None = Field(default=None, ge=0)
    catalog_action: Literal['', 'product', 'packing'] = ''
    catalog_manual: bool | None = None
    source_version: int | None = Field(default=None, ge=1)
    manual_fields: list[Identifier] = Field(default_factory=list, max_length=30)
    details: OfferDetails = Field(default_factory=OfferDetails)
    source_request_item_id: Identifier = ''
    nomenclature_id: Identifier = ''
    packing_id: Identifier = ''
    quantity: Identifier = ''
    unit_price: Identifier = ''
    currency_id: Identifier = ''
    delivery_days: Identifier = ''


class Freight(Input):
    enabled: bool = False
    amount: Identifier = ''
    currency_id: Identifier = ''
    comment: str = Field(default='', max_length=1000)


class Review(Input):
    supplier_id: Identifier = ''
    rfq_id: Identifier = ''
    freight: Freight = Field(default_factory=Freight)
    rows: list[ReviewItem] = Field(max_length=10000)


class ReviewCommand(Input):
    action: Literal['save', 'post']
    version: int = Field(ge=1)
    draft: Review


def to_sheet(draft: Review) -> QuoteSheetInput:
    if not draft.supplier_id or not draft.rows:
        raise DomainError('REVIEW_INCOMPLETE', 'Выберите поставщика и добавьте строки квоты.')
    items = []
    for index, row in enumerate(draft.rows):
        price = row.unit_price.replace(',', '.')
        if not (row.nomenclature_id and row.packing_id and row.currency_id
                and re.fullmatch(r'[0-9]+', row.quantity) and int(row.quantity) > 0
                and re.fullmatch(r'[0-9]+(?:\.[0-9]{1,8})?', price)
                and re.fullmatch(r'[0-9]+', row.delivery_days) and int(row.delivery_days) <= 2147483647):
            raise DomainError('REVIEW_INCOMPLETE', f'Строка {index+1}. Проверьте товар, фасовку, количество, '
                              'цену, валюту и срок поставки.', 422, f'items.{index}')
        items.append(dict(source_request_item_id=row.source_request_item_id or None,
                          nomenclature_id=row.nomenclature_id, packing_id=row.packing_id,
                          quantity=row.quantity, unit_price=price, currency_id=row.currency_id,
                          delivery_days=int(row.delivery_days)))
    freight = draft.freight
    extra = None
    if freight.enabled:
        extra = dict(amount=''.join(freight.amount.split()).replace(',', '.'),
                     currency_id=freight.currency_id, comment=freight.comment)
    try:
        return QuoteSheetInput.model_validate(dict(supplier_id=draft.supplier_id,
                                                    supplier_request_id=draft.rfq_id or None,
                                                    items=items, extra_freight=extra))
    except ValidationError as exc:
        issue = exc.errors()[0]
        reason = str(issue['msg']).removeprefix('Value error, ')
        if not issue['loc']:
            raise DomainError('REVIEW_DUPLICATE', reason) from None
        raise DomainError('REVIEW_FORMAT', 'Проверьте числовые поля и экстрафрахт.', 422,
                          '.'.join(map(str, issue['loc']))) from None


@router.post('/requests/{request_id}/jobs/{job_id}/files/{file_id}/review')
def save_review(request_id: str, job_id: str, file_id: str, body: ReviewCommand, db: DB, user: Actor,
                idempotency_key: str | None = Header(default=None)):
    check_procurement(db, user, request_id)
    entry = db.scalar(select(QuoteAnalysisFile).join(QuoteAnalysis).join(
        FileRecord, FileRecord.id == QuoteAnalysisFile.file_id).where(
            QuoteAnalysis.request_id == request_id, QuoteAnalysis.id == job_id,
            QuoteAnalysisFile.file_id == file_id, QuoteAnalysisFile.status == 'completed',
            FileRecord.request_id == request_id, FileRecord.status == 'clean',
        ).with_for_update(of=QuoteAnalysisFile))
    if not entry or entry.result is None:
        raise DomainError('REVIEW_NOT_FOUND', 'КП недоступно для редактирования.', 404)

    def apply():
        if (entry.review or {}).get('quote_id'):
            raise DomainError('REVIEW_POSTED', 'По этому файлу квота уже проведена. Обновите список.', 409)
        check_version(entry, body.version)
        previous = {'version': entry.version, 'draft': (entry.review or {}).get('draft')}
        draft = body.draft
        source_rows = (entry.result or {}).get('items') or []
        if any(row.source_index is not None and row.source_index >= len(source_rows) for row in draft.rows):
            raise DomainError('REVIEW_SOURCE', 'Позиция отсутствует в исходном КП.')
        receipt = {}
        supplier_id = db.scalar(select(Counterparty.id).where(
            Counterparty.id == draft.supplier_id, Counterparty.kind.in_(('supplier', 'both')),
            Counterparty.archived.is_(False), client_predicate(db, user),
        )) if draft.supplier_id else None
        if draft.supplier_id and not supplier_id:
            raise DomainError('AI_SUPPLIER', 'Выберите доступного поставщика из справочника.', 422, 'supplier_id')
        comparison = prepare_quote_comparison(db, user, request_id, [
            {**(entry.result or {}), 'file_id': file_id, 'supplier_id': supplier_id},
        ])['documents'][0]
        reviewed_at = utcnow().isoformat()
        decisions: list[dict[str, Any]] = []
        for row in draft.rows:
            if row.source_index is None:
                decisions.append({})
                continue
            proposed = comparison['items'][row.source_index]
            source = proposed.get('field_evidence', {})
            reviewed_values = {**row.details.model_dump(), **row.model_dump(include={
                'quantity', 'unit_price', 'currency_id', 'delivery_days', 'nomenclature_id', 'packing_id',
                'source_request_item_id',
            })}
            decisions.append({
                key: {**source.get(key, {}), 'draft_value': value,
                      'confirmed_value': value if body.action == 'post' else None,
                      'reviewed_at': reviewed_at,
                      'reviewed_by': user.id,
                      'decision': 'confirmed' if body.action == 'post' else 'draft'}
                for key, value in reviewed_values.items()
            })
        if body.action == 'post':
            offers = prepare_catalog(db, user, request_id, draft)
            for row, offer, decision in zip(draft.rows, offers, decisions, strict=True):
                final_values = {**row.details.model_dump(), **row.model_dump(include={
                    'quantity', 'unit_price', 'currency_id', 'delivery_days', 'nomenclature_id', 'packing_id',
                    'source_request_item_id',
                })}
                for key in decision:
                    decision[key]['final_value'] = final_values[key]
                if row.source_index is not None:
                    source = source_rows[row.source_index]
                    offer.update(source_file_id=file_id, source_row=str(row.source_index + 1))
                    for field in ('name_ru', 'supplier_article', 'brand', 'purity', 'notes', 'lead_time', 'cas_raw', 'sheet', 'row', 'page'):
                        if source.get(field) is not None:
                            offer['printed_' + field] = str(source[field])
            result = record_quote_sheet(db, user, request_id, to_sheet(draft), offers=offers)
            receipt = {'quote_id': result['id'], 'quote_number': result['number']}
        entry.version += 1
        entry.review = {'draft': draft.model_dump(), 'editor_id': user.id, 'updated_at': reviewed_at,
                        'field_decisions': decisions, **receipt}
        summary = {'version': entry.version, 'rows': len(draft.rows), **receipt}
        audit(db, user, 'ai_quote_analysis_file', entry.id, 'review_' + body.action, before=previous,
              after={**summary, 'draft': entry.review['draft']})
        db.flush()
        return summary

    return replayable(db, user, idempotency_key, f'ai.review:{entry.id}', body.model_dump(), apply)
