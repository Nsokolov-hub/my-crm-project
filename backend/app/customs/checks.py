"""Conservative suggestions: exact product matches and labelled substance-level references."""

import base64
import json
import re
import time
from typing import Any

import httpx
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.assistant.cas_lookup import PUBCHEM, read
from app.assistant.web_search import PRIVATE, cached_results, official_page, product_image, technical_url
from app.core.db import as_utc, utcnow
from app.core.errors import DomainError
from app.core.models import User
from app.crm.models import Nomenclature
from app.customs.data import MIXTURE, cas_valid, evidence, normalize
from app.customs.models import CustomsBatch, CustomsRow
from app.customs.origins import nominal, require_access


def issue(code: str, message: str, field: str, severity: str = 'conflict') -> dict[str, str]:
    return {'code': code, 'message': message, 'field': field, 'severity': severity}


def suggestions_for(fields: dict[str, str], values: dict[str, str], source: dict[str, Any],
                    out: list[dict[str, Any]], issues: list[dict[str, str]]) -> None:
    for key, value in values.items():
        if not value or key == 'row_number':
            continue
        old = fields.get(key)
        if old and normalize(old) == normalize(value):
            continue
        out.append({'field': key, 'value': value, 'source': {**source, 'fields': [key]}})
        if old and key in ('cas', 'article', 'formula'):
            issues.append(issue('REFERENCE_' + key.upper(), f'В источнике «{source["label"]}» найдено другое значение.', key))


def local_check(db: Session, user: User, batch: CustomsBatch, row: CustomsRow) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    fields = row.fields
    out: list[dict[str, Any]] = []
    issues: list[dict[str, str]] = []
    article, maker = fields.get('article'), fields.get('manufacturer')
    if article and maker:
        products = db.scalars(select(Nomenclature).where(Nomenclature.active.is_(True),
            func.lower(func.trim(Nomenclature.article)) == article.lower().strip(),
            func.lower(func.trim(Nomenclature.manufacturer)) == maker.lower().strip()).limit(3)).all()
        if len(products) == 1:
            product = products[0]
            source = evidence('Карточка номенклатуры CRM · ' + product.name, kind='crm',
                              details=f'Артикул {product.article}; актуализировано {product.updated_at.isoformat()}')
            values = nominal(product)
            if fields.get('cas') and values.get('cas') and fields['cas'] != values['cas']:
                issues.append(issue('CRM_IDENTITY', 'CAS в карточке точного артикула отличается. Сверьте продукт.', 'cas'))
                values = {'cas': values['cas']}
            suggestions_for(fields, values, source, out, issues)
        elif len(products) > 1:
            issues.append(issue('CRM_MULTIPLE', 'Для производителя и артикула найдено несколько карточек CRM.', 'article'))
        # Reuse only fresh, reviewed descriptions with the same exact product identity and compatible CAS.
        previous = db.execute(select(CustomsRow, CustomsBatch).join(CustomsBatch, CustomsBatch.id == CustomsRow.batch_id)
            .where(CustomsBatch.owner_id == user.id, CustomsBatch.id != batch.id, CustomsRow.review_status == 'reviewed',
                   CustomsRow.reviewed_at.is_not(None)).order_by(CustomsRow.reviewed_at.desc()).limit(500))
        for candidate, dossier in previous:
            if not candidate.reviewed_at or (utcnow() - as_utc(candidate.reviewed_at)).days > 365:
                continue
            other = candidate.fields
            if normalize(other.get('article', '')) != normalize(article) or normalize(other.get('manufacturer', '')) != normalize(maker):
                continue
            if fields.get('cas') and other.get('cas') and other['cas'] != fields['cas']:
                continue
            try:
                require_access(db, user, dossier)
            except DomainError:
                continue
            reusable = {k: v for k, v in other.items() if k in ('name_ru', 'name_en', 'trade_name', 'chemical_name',
                'synonyms', 'formula', 'use', 'description', 'product_type')}
            source = evidence('Ранее проверенный товар · ' + dossier.title, kind='reviewed', details=candidate.reviewed_at.isoformat())
            suggestions_for(fields, reusable, source, out, issues)
            break
    cas = fields.get('cas', '')
    if cas_valid(cas):
        for sibling in db.scalars(select(CustomsRow).where(CustomsRow.batch_id == batch.id, CustomsRow.id != row.id)):
            if sibling.fields.get('cas') != cas:
                continue
            first = fields.get('name_ru') or fields.get('name_en') or ''
            second = sibling.fields.get('name_ru') or sibling.fields.get('name_en') or ''
            if normalize(first) != normalize(second) and (not fields.get('article') or fields.get('article') != sibling.fields.get('article')):
                issues.append(issue('SHARED_CAS', 'Этот CAS встречается у другой позиции. Проверьте идентификаторы; объединение не выполнялось.', 'cas', 'warning'))
                break
    return out, issues


def pubchem(cas: str) -> tuple[dict[str, str], dict[str, Any] | None, list[str]]:
    """The CAS synonym must belong to exactly one compound; properties remain reference data."""
    with httpx.Client(timeout=httpx.Timeout(4, connect=2), trust_env=False,
                      headers={'User-Agent': 'OGK-CRM/1.0 (CAS reference)'}) as client:
        payload = json.loads(read(client, f'{PUBCHEM}/rest/pug/compound/name/{cas}/synonyms/JSON'))
        entries = payload['InformationList']['Information']
        if len(entries) != 1 or cas not in entries[0]['Synonym']:
            return {}, None, []
        cid = int(entries[0]['CID'])
        payload = json.loads(read(client, f'{PUBCHEM}/rest/pug/compound/cid/{cid}/property/MolecularFormula,IUPACName,Title/JSON'))
        entries_properties = payload['PropertyTable']['Properties']
        if len(entries_properties) != 1 or int(entries_properties[0]['CID']) != cid:
            return {}, None, []
        props = entries_properties[0]
        props_map = {'formula': str(props.get('MolecularFormula') or ''), 'chemical_name': str(props.get('IUPACName') or '')}
        return props_map, evidence(f'PubChem CID {cid} · сведения о веществе', kind='reference',
            url=f'{PUBCHEM}/compound/{cid}', scope='substance', details=f'CAS {cas} найден среди синонимов.'), list(entries[0]['Synonym'])


def external_check(fields: dict[str, str]) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, str]]]:
    suggestions: list[dict[str, Any]] = []
    sources: list[dict[str, Any]] = []
    issues: list[dict[str, str]] = []
    cas = fields.get('cas', '')
    names = ' '.join(fields.get(key, '') for key in ('name_ru', 'name_en', 'product_type'))
    failures = (httpx.HTTPError, ValueError, TypeError, KeyError, IndexError, AttributeError)
    if cas_valid(cas):
        try:
            values, source, synonyms = pubchem(cas)
            if source:
                sources.append(source)
                if MIXTURE.search(names):
                    values.pop('formula', None)
                # CAS alone cannot prove that a supplied item or its impurity is that substance.
                suggestions_for(fields, values, source, suggestions, issues)
                name_en = fields.get('name_en', '')
                if name_en and normalize(name_en) not in {normalize(s) for s in synonyms if isinstance(s, str)}:
                    issues.append(issue('CAS_NAME_REVIEW', 'Английское название не найдено среди точных синонимов CAS в PubChem. Сверьте название и CAS.', 'cas', 'warning'))
        except failures:
            issues.append(issue('REFERENCE_UNAVAILABLE', 'Не удалось получить сведения PubChem.', 'cas', 'warning'))
    # Product search transmits only expressly enabled public identifiers, never full rows or business data.
    article, maker = fields.get('article', ''), fields.get('manufacturer', '')
    if (article and maker and len(article) <= 100 and len(maker) <= 100 and not PRIVATE.search(article + ' ' + maker)
            and re.fullmatch(r'[\w .+\-/()&®™]+', article + ' ' + maker)):
        query = f'{maker} {article} SDS catalog specification'
    elif cas_valid(cas):
        query = f'{cas} chemical catalog SDS'
    elif (maker and len(maker) <= 100 and (name := fields.get('name_en', '')) and len(name) <= 100
          and not PRIVATE.search(maker + ' ' + name) and re.fullmatch(r'[\w .+\-/()&®™]+', maker + ' ' + name)):
        query = f'{maker} {name} catalog SDS'
    else:
        query = ''
    if query:
        try:
            attempts = 0
            for url, (_, title, snippet, host) in cached_results(query)[:6]:
                excerpt = None
                if attempts < 2 and technical_url(url):
                    attempts += 1
                    page = official_page(url, query, int(time.monotonic() // 300))
                    if page:
                        excerpt, image_url = page
                        if (not fields.get('image') and article and maker and image_url
                                and normalize(article) in normalize(excerpt)
                                and not any(suggestion['field'] == 'image' for suggestion in suggestions)):
                            preview = product_image(image_url, int(time.monotonic() // 300))
                            if preview:
                                photo = evidence(f'Изображение со страницы {title}', kind='image_candidate', url=url,
                                    scope='unverified', fields=['image'],
                                    details='Кандидат из официальной карточки артикула. Проверьте фактический товар и фасовку.')
                                photo['image_url'] = image_url
                                photo['image_jpeg'] = base64.b64encode(preview).decode('ascii')
                                suggestions.append({'field': 'image', 'value': image_url, 'source': photo})
                if excerpt:
                    sources.append(evidence(f'{title} · {host}', kind='manufacturer_page', url=url,
                        scope='product' if article and normalize(article) in normalize(excerpt) else 'unverified',
                        details='Полученный фрагмент страницы; идентичность и значения требуют подтверждения: ' + excerpt))
                    continue
                haystack = normalize(title + ' ' + snippet)
                exact = bool(article and maker and normalize(article) in haystack and normalize(maker) in haystack)
                sources.append(evidence(f'{title} · {host}', kind='search', url=url, scope='product' if exact else 'unverified',
                    details='Поисковый фрагмент, требует сверки: ' + snippet))
        except failures:
            pass
    if not sources:
        issues.append(issue('NO_PUBLIC_SOURCE', 'Релевантный внешний источник не найден. Запросите документацию у поставщика.', 'sds', 'warning'))
    return suggestions, sources, issues
