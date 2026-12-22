"""CAS-only reference lookups. No supplier, price, file, or user text leaves the CRM."""

import json
import re
from functools import lru_cache
from html.parser import HTMLParser
from threading import BoundedSemaphore, Lock
from time import monotonic, sleep
from typing import Any

import httpx
from fastapi import APIRouter
from sqlalchemy import select

from app.assistant.inference import OfferLine
from app.core.db import DB
from app.core.errors import DomainError
from app.core.security import Actor, require_permission
from app.crm.models import ProductGroup
from app.crm.transport import storage_temperature

router = APIRouter()
PUBCHEM = 'https://pubchem.ncbi.nlm.nih.gov'
_slots = BoundedSemaphore(3)
_pubchem_lock = Lock()
_last_request = 0.0


class VisibleText(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts: list[str] = []
        self.hidden = False

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style'):
            self.hidden = True

    def handle_endtag(self, tag):
        if tag in ('script', 'style'):
            self.hidden = False

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)


def chemical_book(html: str, cas: str) -> dict:
    parser = VisibleText()
    parser.feed(html)
    text = ' '.join(' '.join(parser.parts).split())
    fields: dict[str, list[str]] = {}
    for label, value in re.findall(r'\[([^\[\]]{1,50})\]\s*([^\[]+)', text):
        fields.setdefault(label.strip().lower().rstrip('.'), []).append(value.strip())
    if fields.get('cas') != [cas]:
        return {}
    result: dict[str, Any] = {}
    categories = ' '.join(v for key in ('uses', 'product categories', 'categories') for v in fields.get(key, []))
    if re.search(r'\b(?:certified reference material|reference standard)s?\b', categories, re.I):
        result['group'] = 'reference_standards'
    elif re.search(r'\breagents?\b', categories, re.I):
        result['group'] = 'reagents'
    temperatures = set()
    for key in ('storage temp', 'storage temperature', 'storage'):
        for value in fields.get(key, []):
            # Never convert a limit ("below 30°C") or a melting point to a storage setpoint.
            for candidate in re.findall(r'(?:^|\()\s*([+−-]?\d+(?:\.\d+)?(?:\s*(?:[-–—]|to|~)\s*[+−-]?\d+(?:\.\d+)?)?)\s*(?:°\s*C|℃)(?=\s*(?:\)|\.|$))', value, re.I):
                try:
                    temperatures.add(storage_temperature(candidate.replace('~', '-')))
                except ValueError:
                    continue
    if len(temperatures) == 1:
        result['storage_temperature'] = temperatures.pop()
    transport = ' '.join(v for key in ('un number', 'un no', 'ridadr') for v in fields.get(key, []))
    result['un'] = sorted(set(re.findall(r'\bUN\s*([0-9]{4})\b', transport, re.I)))
    return result


def un_numbers(record: dict) -> set[str]:
    numbers = set()
    if record.get('TOCHeading') == 'UN Number':
        for info in record.get('Information', []):
            for line in info.get('Value', {}).get('StringWithMarkup', []):
                if match := re.fullmatch(r'(?:UN\s*)?([0-9]{4})', line.get('String', '').strip()):
                    numbers.add(match[1])
    for child in record.get('Section', []):
        numbers.update(un_numbers(child))
    return numbers


def read(client: httpx.Client, url: str) -> bytes:
    global _last_request
    if url.startswith(PUBCHEM):
        with _pubchem_lock:
            sleep(max(0, 0.27 - (monotonic() - _last_request)))
            _last_request = monotonic()
    data = bytearray()
    deadline = monotonic() + 6
    with client.stream('GET', url) as response:
        response.raise_for_status()
        for part in response.iter_bytes(32768):
            if len(data) + len(part) > 1_500_000 or monotonic() > deadline:
                raise ValueError('Reference response too large')
            data.extend(part)
    return bytes(data)


@lru_cache(maxsize=1024)
def lookup(cas: str, time_bucket: int) -> dict:
    book = f'https://www.chemicalbook.com/CASEN_{cas}.htm'
    result: dict[str, Any] = {'cas': cas}
    failures = (httpx.HTTPError, ValueError, TypeError, KeyError, IndexError, AttributeError)
    with _slots, httpx.Client(timeout=httpx.Timeout(4, connect=2), trust_env=False,
                              headers={'User-Agent': 'OGK-CRM/1.0 (CAS reference lookup)'}) as client:
        try:
            facts = chemical_book(read(client, book).decode('utf-8', 'replace'), cas)
            if facts:
                result.update(facts, book=book)
        except failures:
            pass
        numbers = set(result.pop('un', []))
        try:
            payload = json.loads(read(client, f'{PUBCHEM}/rest/pug/compound/name/{cas}/synonyms/JSON'))
            entries = payload['InformationList']['Information']
            if len(entries) == 1 and cas in entries[0]['Synonym']:
                cid = int(entries[0]['CID'])
                result['pubchem'] = f'{PUBCHEM}/compound/{cid}#section=UN-Number'
                record = json.loads(read(client, f'{PUBCHEM}/rest/pug_view/data/compound/{cid}/JSON?heading=UN%20Number'))['Record']
                if record['RecordNumber'] == cid:
                    numbers.update(un_numbers(record))
        except failures:
            pass
    if len(numbers) == 1:
        result['transport_hazard'] = 'UN' + numbers.pop()
    elif numbers:
        result['conflicts'] = sorted('UN' + number for number in numbers)
    return result


@router.get('/cas/{cas}')
def reference(cas: str, db: DB, user: Actor):
    require_permission(db, user, 'catalog.read')
    require_permission(db, user, 'quotes.write')
    if not re.fullmatch(r'[0-9]{2,7}-[0-9]{2}-[0-9]', cas) or not OfferLine.valid_cas(cas):
        raise DomainError('AI_CAS', 'Проверьте номер CAS и контрольную цифру.')
    groups = dict(db.execute(select(ProductGroup.slug, ProductGroup.name).where(ProductGroup.active)).tuples().all())
    db.rollback()
    result = lookup(cas, int(monotonic() // 900))
    return {**result, 'product_group': groups.get(result.get('group', ''))}
