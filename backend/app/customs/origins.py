"""Read only source objects visible to the dossier owner, without purchase prices."""

from typing import Any

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.assistant.access import require_assistant
from app.business.models import SupplierOrder, SupplierOrderLine
from app.commerce.models import Execution, Manufacturer, Product, Quote, Substance, Wave, WaveAllocation
from app.communication.access import check_wave
from app.core.errors import DomainError
from app.core.models import User
from app.core.security import check_request, request_predicate, require_permission
from app.core.service import plain
from app.crm.models import Nomenclature, Packing, QuoteItem, QuoteSheet, Request, RequestItem
from app.customs.data import MAX_ROWS
from app.customs.models import CustomsBatch


def require_access(db: Session, user: User, batch: CustomsBatch | None = None) -> None:
    require_assistant(user)
    require_permission(db, user, 'catalog.read')
    if batch is None:
        return
    if batch.owner_id != user.id:
        raise DomainError('NOT_FOUND', 'Комплект не найден или недоступен.', 404)
    kind = batch.origin.get('kind')
    if kind == 'order':
        require_permission(db, user, 'procurement.write')
    if kind == 'wave':
        for source_id in batch.origin.get('ids', []):
            check_wave(db, user, source_id)
    for request_id in batch.request_ids:
        check_request(db, user, request_id)
        if kind in ('quote', 'order', 'wave'):
            require_permission(db, user, 'finance.purchase.read', request_id)


def fields(**values: Any) -> dict[str, str]:
    return {key: str(plain(value)) for key, value in values.items() if value is not None and value != ''}


def nominal(n: Nomenclature | None, p: Packing | None = None) -> dict[str, str]:
    if n is None:
        return {}
    return fields(name_ru=n.name, manufacturer=n.manufacturer, article=n.article, cas=n.cas,
                  formula=n.linear_formula, purity=n.purity, description=n.description,
                  storage=n.storage_temperature, hazard=n.transport_hazard,
                  packaging=p.display_name if p else None)


def quote_fields(db: Session, quote: QuoteItem) -> dict[str, str]:
    return {**nominal(db.get(Nomenclature, quote.nomenclature_id), db.get(Packing, quote.packing_id)),
            **fields(quantity=quote.quantity)}


def execution_fields(db: Session, ex: Execution) -> dict[str, str]:
    if ex.quote_item_id and (quote := db.get(QuoteItem, ex.quote_item_id)):
        return quote_fields(db, quote)
    if ex.quote_id and (old := db.get(Quote, ex.quote_id)) and (product := db.get(Product, old.product_id)):
        substance = db.get(Substance, product.substance_id)
        maker = db.get(Manufacturer, product.manufacturer_id)
        return fields(name_ru=product.name, manufacturer=maker.name if maker else None, article=product.article,
                      purity=product.purity, packaging=product.packaging, cas=substance.cas if substance else None)
    return fields(name_ru=ex.snapshot.get('name'))


def from_crm(db: Session, user: User, kind: str, ids: list[str]) -> tuple[list[dict[str, Any]], list[str]]:
    rows: list[dict[str, Any]] = []
    request_ids: set[str] = set()

    def add(source: dict[str, str], label: str, source_id: str) -> None:
        n = len(rows) + 1
        if n > MAX_ROWS:
            raise DomainError('CUSTOMS_ROW_COUNT', 'В комплекте допускается до 1000 позиций.', 422)
        rows.append({'fields': {'row_number': str(n), **source},
                     'original': {'label': label, 'row': n, 'crm_id': source_id}})

    def procure(request_id: str) -> None:
        check_request(db, user, request_id)
        require_permission(db, user, 'finance.purchase.read', request_id)
        request_ids.add(request_id)

    for source_id in ids:
        if kind == 'request':
            request = check_request(db, user, source_id)
            request_ids.add(request.id)
            for i in db.scalars(select(RequestItem).where(RequestItem.request_id == request.id,
                    RequestItem.archived.is_(False), RequestItem.quote_only.is_(False))
                    .order_by(RequestItem.created_at, RequestItem.id)):
                n = db.get(Nomenclature, i.nomenclature_id) if i.nomenclature_id else None
                p = db.get(Packing, i.packing_id) if i.packing_id else None
                # Explicit requested data takes precedence; differences are retained in the source snapshot.
                value = {**nominal(n, p), **fields(name_ru=i.description, article=i.article, cas=i.cas,
                    purity=i.purity, packaging=i.packaging, quantity=i.quantity if (i.unit or '').casefold() in ('pcs', 'шт', 'уп', 'упак') else None)}
                if i.quantity is not None and 'quantity' not in value:
                    value['notes'] = f'Количество из заявки: {i.quantity} {i.unit or ""}. Уточните число упаковок.'
                add(value, f'Заявка {request.number} (предварительно)', i.id)
        elif kind == 'product':
            n = db.get(Nomenclature, source_id)
            if n is None or not n.active:
                raise DomainError('NOT_FOUND', 'Товар не найден или недоступен.', 404)
            add(nominal(n), 'Номенклатура CRM (справочные сведения)', n.id)
        elif kind == 'quote':
            sheet = db.get(QuoteSheet, source_id)
            if sheet is None or sheet.archived:
                raise DomainError('NOT_FOUND', 'Квота не найдена или недоступна.', 404)
            procure(sheet.request_id)
            for item in db.scalars(select(QuoteItem).where(QuoteItem.quote_id == sheet.id,
                    QuoteItem.archived.is_(False), QuoteItem.archive_status == 'active')
                    .order_by(QuoteItem.created_at, QuoteItem.id)):
                add(quote_fields(db, item), f'Квота {sheet.number} (предварительно)', item.id)
        elif kind == 'order':
            require_permission(db, user, 'procurement.write')
            order = db.get(SupplierOrder, source_id)
            if order is None:
                raise DomainError('NOT_FOUND', 'Заказ не найден или недоступен.', 404)
            for line in db.scalars(select(SupplierOrderLine).where(SupplierOrderLine.order_id == order.id,
                    SupplierOrderLine.status != 'cancelled').order_by(SupplierOrderLine.created_at, SupplierOrderLine.id)):
                ex = db.get(Execution, line.execution_id)
                if ex is None:
                    raise DomainError('CUSTOMS_ORIGIN', 'Не удалось прочитать состав заказа.', 409)
                procure(ex.request_id)
                value = {**execution_fields(db, ex), **fields(name_ru=line.snapshot.get('name'),
                    manufacturer=line.snapshot.get('manufacturer'), article=line.snapshot.get('article'),
                    packaging=line.snapshot.get('packaging'))}
                value.pop('quantity', None)
                if ex.unit == 'pcs':
                    value.update(fields(quantity=line.quantity))
                else:
                    value['notes'] = f'Заказано: {line.quantity} {ex.unit}. Уточните число упаковок.'
                add(value, f'Заказ поставщику {order.number}', line.id)
        elif kind == 'wave':
            wave = check_wave(db, user, source_id)
            if wave.archived:
                raise DomainError('NOT_FOUND', 'Волна не найдена или недоступна.', 404)
            for allocation in db.scalars(select(WaveAllocation).where(WaveAllocation.wave_id == wave.id,
                    WaveAllocation.active.is_(True)).order_by(WaveAllocation.created_at, WaveAllocation.id)):
                ex = db.get(Execution, allocation.execution_id)
                if ex is None:
                    raise DomainError('CUSTOMS_ORIGIN', 'Не удалось прочитать состав волны.', 409)
                procure(ex.request_id)
                value = execution_fields(db, ex)
                value.pop('quantity', None)
                if ex.unit == 'pcs':
                    value.update(fields(quantity=allocation.quantity))
                else:
                    value['notes'] = f'В волне: {allocation.quantity} {ex.unit}. Уточните число упаковок.'
                add(value, f'Волна {wave.number}', allocation.id)
    return rows, sorted(request_ids)


def choices(db: Session, user: User, kind: str, q: str) -> list[dict[str, str]]:
    if kind == 'request':
        statement = select(Request).where(request_predicate(db, user), Request.archived.is_(False))
        if q:
            statement = statement.where(or_(Request.number.ilike(f'%{q}%'), Request.title.ilike(f'%{q}%')))
        return [{'id': row.id, 'name': f'{row.number} · {row.title}'} for row in db.scalars(
            statement.order_by(Request.created_at.desc()).limit(100))]
    if kind == 'product':
        products = select(Nomenclature).where(Nomenclature.active.is_(True))
        if q:
            products = products.where(or_(Nomenclature.name.ilike(f'%{q}%'), Nomenclature.article.ilike(f'%{q}%'),
                                            Nomenclature.cas.ilike(f'%{q}%')))
        return [{'id': row.id, 'name': ' · '.join(v for v in (row.name, row.article, row.manufacturer) if v)}
                for row in db.scalars(products.order_by(Nomenclature.name).limit(100))]
    if kind == 'quote':
        sheets = (select(QuoteSheet).join(Request, Request.id == QuoteSheet.request_id)
                     .where(request_predicate(db, user), request_predicate(db, user, 'finance.purchase.read'),
                            QuoteSheet.archived.is_(False)))
        if q:
            sheets = sheets.where(or_(QuoteSheet.number.ilike(f'%{q}%'), Request.number.ilike(f'%{q}%')))
        return [{'id': row.id, 'name': row.number} for row in db.scalars(sheets.order_by(QuoteSheet.created_at.desc()).limit(100))]
    if kind == 'order':
        require_permission(db, user, 'procurement.write')
        orders = select(SupplierOrder)
        if q:
            orders = orders.where(SupplierOrder.number.ilike(f'%{q}%'))
        candidates = [(row.id, row.number) for row in db.scalars(orders.order_by(SupplierOrder.created_at.desc()).limit(200))]
    else:
        waves = select(Wave).where(Wave.archived.is_(False))
        if q:
            waves = waves.where(Wave.number.ilike(f'%{q}%'))
        candidates = [(row.id, row.number) for row in db.scalars(waves.order_by(Wave.created_at.desc()).limit(200))]
    visible = []
    for source_id, name in candidates:
        try:
            rows, _ = from_crm(db, user, kind, [source_id])
        except DomainError:
            continue
        if rows:
            visible.append({'id': source_id, 'name': name})
        if len(visible) >= 100:
            break
    return visible
