"""Conservative deterministic extraction of explicitly labelled supplier quote tables.

Use the model when a table cannot be read without guessing its column layout or
price meaning. The parser is deliberately independent of the desktop program,
and uses the same CRM offer fields and workbook cell representation as imports.
"""

import csv
import io
import re
from collections.abc import Sequence
from decimal import Decimal, InvalidOperation
from typing import Any
from xml.etree.ElementTree import ParseError
from zipfile import BadZipFile, ZipFile

from defusedxml.common import DefusedXmlException
from openpyxl import load_workbook
from openpyxl.utils.exceptions import InvalidFileException

from app.assistant.lead_time import lead_days
from app.assistant.quote_evidence import single_cas
from app.crm.imports import string_value

_HEADER_FIELDS = {
    'name': ('name', 'product name', 'name of compound', 'compound name', 'name of product', 'description',
             'material description', 'наименование', 'название', 'товар'),
    'article': ('article', 'cat no', 'cat num', 'cat number', 'cat code', 'catalog no', 'catalogue no',
                'catalog number', 'catalogue number', 'item code', 'sku', 'артикул'),
    'supplier_article': ('supplier article', 'supplier catalogue no', 'артикул поставщика'),
    'name_ru': ('name in russian', 'русское название', 'наименование на русском'),
    'purity': ('purity', 'concentration', 'чистота', 'концентрация'),
    'notes': ('remarks', 'comment', 'notes', 'примечания', 'примечание'),
    'cas': ('cas', 'cas no', 'cas number', 'cas номер'),
    'manufacturer': ('make', 'manufacturer', 'brand', 'produce', 'mfg', 'производитель', 'бренд'),
    'product_group': ('product group', 'группа', 'товарная группа', 'группа товара', 'категория'),
    'storage_temperature': ('storage temperature', 'температура хранения', 'температурный режим', 'температура'),
    'transport_hazard': ('transport hazard', 'UN', 'UN number', 'UN No.', 'опасность', 'UN (опасность)', 'номер ООН'),
    'article_or_cas': ('cas cat', 'cat cas', 'cas no cat no', 'cat no cas no', 'art cas', 'cas art',
                       'cat code cas no', 'cas no cat code'),
    'packaging': ('pack', 'packing', 'pack size', 'packaging', 'pkng', 'pkng size', 'packaging mg', 'фасовка', 'значение фасовки', 'размер фасовки'),
    'packing_unit': ('packing unit', 'единица фасовки'),
    'quantity': ('qty', 'quantity', 'количество', 'кол-во', 'количество фасовок', 'кол-во фасовок'),
    'unit_price': ('unit price', 'price per unit', 'rate', 'unit rate', 'цена за единицу', 'цена за фасовку', 'цена за уп.'),
    'price': ('price', 'цена'),
    'total': ('total', 'total price', 'total amount', 'amount', 'итоговая сумма', 'сумма', 'стоимость всего'),
    'currency': ('currency', 'валюта'),
    'lead_time': ('lead time', 'time line', 'timeline', 'delivery', 'delivery time', 'delivery days',
                  'срок поставки', 'срок дней', 'срок поставки дней', 'срок доставки', 'срок доставки дней'),
}
_CURRENCIES = {'INR', 'RUB', 'USD', 'EUR', 'GBP', 'CNY', 'JPY', 'HKD', 'AED', 'CAD', 'AUD', 'SGD', 'CHF',
               'KZT', 'TRY', 'BYN', 'KRW', 'PKR', 'LKR', 'NPR', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'RMB'}
_CURRENCY_PATTERN = re.compile(r'(?<![A-Z])(' + '|'.join(sorted(_CURRENCIES)) + r')(?![A-Z])', re.I)
_CURRENCY_SIGNS = {'₹': 'INR', '€': 'EUR', '£': 'GBP', '₽': 'RUB'}
_MASS = r'mg|mcg|g|kg|µg|μg|ug|мг|г|кг'
_VOLUME = r'ml|l|ltr|litre|liter|мл|л'
_PACKAGE = r'pcs?\.?|packs?|packages?|vials?|bottles?|шт\.?|уп\.?|фасовок|фасовку|упаковок|упаковку|упаковка|флакон'
_BASIS_UNITS = re.compile(r'(?<!\w)(' + '|'.join((_MASS, _VOLUME, _PACKAGE)) + r')(?!\w)', re.I)
_CAS = re.compile(r'(?<!\d)\d{2,7}-\d{2}-\d(?!\d)')
_EXPLICIT_CAS = re.compile(r'^\s*CAS\s*(?:No\.?|#|:)?[\s:-]*(\d{2,7}-\d{2}-\d)\s*$', re.I)
_BLANK = {'', '-', '—', '–', 'na', 'n/a', 'null', 'none'}
_NO_OFFER = re.compile(r'^(?:no (?:offer|quote)|not available|regret|quote you later|cannot supply)\.?$', re.I)
_FOOTER = re.compile(r'^(?:sub\s*total|grand\s*total|total|shipping(?:\s+charges?)?|freight(?:\s+charges?)?'
                     r'|discount|tax|gst|vat|итого|всего|доставка|ндс|скидка|сумма)(?:\s*\([^)]*\))?\s*:?(?:\s*)$', re.I)
_TERMS = re.compile(r'^(?:terms(?: and conditions)?|payment terms|terms of payment|условия оплаты'
                    r'|условия поставки|примечание|notes?|remarks?)\b', re.I)
_GROUPED = re.compile(r'^\d{1,3}(?:,\d{2})*,\d{3}(?:\.\d+)?$|^\d{1,3}(?:,\d{3})+(?:\.\d+)?$')
_NUMBER = re.compile(r'^\d{1,15}(?:\.\d{1,8})?$')
_PRICE_HEADER_HINT = re.compile(r'^(?:unitprice|price(?:in|per)?|rate|unitamount|rateper|цена|стоимость|тариф)')


def _normalize(value: str) -> str:
    return re.sub(r'[^\w]+|_', '', value.casefold())


_ALIASES = {_normalize(alias): field for field, names in _HEADER_FIELDS.items() for alias in names}


def _currencies(text: str) -> set[str]:
    found = {match.group(1).upper() for match in _CURRENCY_PATTERN.finditer(text)}
    if 'RMB' in found:
        found.remove('RMB')
        found.add('CNY')
    return found | {code for sign, code in _CURRENCY_SIGNS.items() if sign in text}


def _basis(text: str) -> str | None:
    units = {match.group(1).casefold().rstrip('.') for match in _BASIS_UNITS.finditer(text)}
    categories = {
        category for category, pattern in (('mass', _MASS), ('volume', _VOLUME), ('package', _PACKAGE))
        if any(re.fullmatch(pattern, unit, re.I) for unit in units)
    }
    return next(iter(categories)) if len(categories) == 1 else None


def _strip_currency(text: str) -> str:
    text = _CURRENCY_PATTERN.sub('', text)
    return re.sub(r'[₹€£₽$¥]|(?<!\w)Rs\.?(?!\w)', '', text, flags=re.I)


def _header_kind(text: str) -> str | None:
    plain = _strip_currency(text)
    direct = _ALIASES.get(_normalize(plain))
    if direct:
        return direct
    if re.match(r'^\s*(?:qty|quantity|количество|кол-во)\b', plain, re.I) and _basis(plain):
        return 'quantity'
    if re.match(r'^\s*(?:unit price|rate|price|цена)\b', plain, re.I) and _basis(plain):
        return 'unit_price'
    return None


def _header(cells: Sequence[str]) -> dict[str, int] | None:
    columns: dict[str, int] = {}
    duplicates: set[str] = set()
    for index, cell in enumerate(cells):
        kind = _header_kind(cell)
        if kind is not None:
            if kind in columns:
                duplicates.add(kind)
            columns[kind] = index
    if not ('name' in columns and ('unit_price' in columns or 'price' in columns) and
            {'article', 'cas', 'article_or_cas', 'packaging', 'quantity'} & columns.keys()):
        return {}
    if duplicates or {'price', 'unit_price'} <= columns.keys():
        return None
    if 'price' in columns and {'кодпоставщика', 'позициязаявки', 'единицафасовки', 'валюта'} <= {_normalize(c) for c in cells}:
        # The CRM quote workbook uses «Цена» for the price of one package.
        columns['unit_price'] = columns.pop('price')
    return columns


def _text(value: str) -> str | None:
    value = ' '.join(value.split())
    return None if value.casefold() in _BLANK else value


def _number(value: str) -> str | None:
    value = ' '.join(value.split())
    if not value:
        return None
    if ' ' in value:
        if not re.fullmatch(r'\d{1,3}(?: \d{3})+(?:[.,]\d+)?', value):
            return None
        value = value.replace(' ', '')
    if _GROUPED.fullmatch(value):
        value = value.replace(',', '')
    elif value.count(',') == 1 and '.' not in value:
        value = value.replace(',', '.')
    if not _NUMBER.fullmatch(value):
        return None
    try:
        return value if Decimal(value) > 0 else None
    except InvalidOperation:
        return None


def _numeric_field(raw: str) -> str | None:
    value = _strip_currency(raw)
    value = _BASIS_UNITS.sub('', value)
    value = re.sub(r'(?:/-|/|\bper\b)\s*$', '', value, flags=re.I)
    return _number(value)


def _cas(value: str) -> str | None:
    return single_cas(value)


def _days(value: str, heading: str) -> int | None:
    if _normalize(heading) in ('deliverydays', 'срокдней', 'срокпоставкидней', 'срокдоставкидней') and re.fullmatch(r'[0-9]{1,4}', value):
        return int(value) if 1 <= int(value) <= 3660 else None
    return lead_days(value)


def _make_item(cells: Sequence[str], header: Sequence[str], columns: dict[str, int],
               *, page: int | None) -> dict[str, Any] | None:
    def cell(field: str) -> str:
        index = columns.get(field, -1)
        return cells[index] if 0 <= index < len(cells) else ''

    def heading(field: str) -> str:
        return header[columns[field]] if field in columns else ''

    name = _text(cell('name'))
    article = _text(cell('article'))
    cas_raw = _text(cell('cas'))
    cas = _cas(cas_raw or '')
    if combined := _text(cell('article_or_cas')):
        combined_is_cas = bool(_CAS.fullmatch(combined) or _EXPLICIT_CAS.fullmatch(combined))
        if combined_is_cas and (combined_cas := _cas(combined)):
            if cas and cas != combined_cas:
                return None
            cas = combined_cas
        elif _CAS.search(combined) or re.match(r'^CAS\b', combined, re.I):
            return None
        elif not article:
            article = combined
        elif article != combined:
            return None
    if article and (explicit_cas := _EXPLICIT_CAS.fullmatch(article)):
        article_cas = _cas(explicit_cas[1])
        if cas and article_cas != cas:
            return None
        cas, article = article_cas, None
    if not name and not article and not cas:
        return None

    price_field = 'unit_price' if 'unit_price' in columns else 'price'
    price_raw = cell(price_field)
    quantity_raw = cell('quantity')
    quantity = _numeric_field(quantity_raw)
    price = _numeric_field(price_raw)
    if _text(quantity_raw) and quantity is None:
        return None
    if _text(price_raw) and price is None and not _NO_OFFER.fullmatch(price_raw.strip()):
        return None
    if price is not None and price_field == 'price' and (quantity is None or Decimal(quantity) != 1):
        # A plain price column cannot prove a per-unit price with multiple units.
        total = _numeric_field(cell('total'))
        if total is None or quantity is None or Decimal(price) * Decimal(quantity) != Decimal(total):
            return None
    currencies = _currencies(heading(price_field)) | _currencies(price_raw) | _currencies(cell('currency'))
    if cell('total'):
        currencies |= _currencies(heading('total')) | _currencies(cell('total'))
        total = _numeric_field(cell('total'))
        if total is not None and price is not None and quantity is not None:
            if Decimal(price) * Decimal(quantity) != Decimal(total):
                return None
    if len(currencies) > 1:
        return None
    if _text(cell('currency')) and not _currencies(cell('currency')):
        return None

    quantity_basis = _basis(heading('quantity'))
    price_basis = _basis(heading(price_field))
    value_quantity_basis = _basis(quantity_raw)
    value_price_basis = _basis(price_raw)
    if quantity_basis and value_quantity_basis and quantity_basis != value_quantity_basis:
        return None
    if price_basis and value_price_basis and price_basis != value_price_basis:
        return None
    packaging = _text(cell('packaging'))
    if packaging and (unit := _text(cell('packing_unit'))):
        packaging = f'{packaging} {unit}'
    elif packaging and _normalize(heading('packaging')) == 'packagingmg' and _number(packaging):
        packaging += ' mg'
    if packaging and quantity and all(b in (None, 'package') for b in
                                      (quantity_basis, value_quantity_basis, price_basis, value_price_basis)):
        # Pack Size + a whole Qty + a validated unit price, no conflicting unit in either column.
        if (Decimal(quantity) == Decimal(quantity).to_integral_value()
                and (quantity_basis == 'package' or _normalize(heading('quantity')) in {'qty', 'quantity', 'количество', 'колво'})
                and re.fullmatch(r'\d+(?:[.,]\d+)?\s*(?:mg|gm?|kg|ml|l|pcs|мг|г|кг|мл|л|шт)\.?', packaging, re.I)):
            quantity_basis = 'package'
            if price:
                price_basis = 'package'
    lead = _text(cell('lead_time'))
    if not any((packaging, quantity, price, lead)) and not _NO_OFFER.fullmatch(price_raw.strip()):
        return None
    item = {
        'name': name, 'article': article, 'cas': cas, 'manufacturer': _text(cell('manufacturer')),
        **{key: _text(cell(key)) for key in ('product_group', 'storage_temperature', 'transport_hazard',
                                            'supplier_article', 'name_ru', 'purity', 'notes') if key in columns},
        **({'cas_raw': cas_raw} if cas_raw and cas_raw != cas else {}),
        **({'line_total': _numeric_field(cell('total'))} if 'total' in columns else {}),
        'packaging': packaging,
        'quantity': quantity, 'quantity_basis': quantity_basis or value_quantity_basis,
        'unit_price': price, 'price_basis': price_basis or value_price_basis,
        'currency': next(iter(currencies), None), 'delivery_days': _days(lead, heading('lead_time')) if lead else None,
        'lead_time': lead, 'page': page,
    }
    # Match the schema limits before any result is used downstream.
    if any(len(value) > (700 if field in ('name', 'name_ru', 'notes', 'cas_raw') else 240)
           for field, value in item.items() if isinstance(value, str)):
        return None
    return item


def _matrix_items(matrix: Sequence[Sequence[str]], *, page: int | None = None,
                  sheet: str | None = None, include_locator: bool = False) -> list[dict[str, Any]] | None:
    items: list[dict[str, Any]] = []
    columns: dict[str, int] = {}
    header: Sequence[str] = []
    for row_number, original in enumerate(matrix, start=1):
        cells = [value.strip() for value in original]
        if not any(cells):
            continue
        candidate = _header(cells)
        if candidate is None:
            return None
        if candidate:
            columns, header = candidate, cells
            continue
        if not columns:
            nonempty = [cell for cell in cells if cell]
            if (len(nonempty) >= 3 and any(_PRICE_HEADER_HINT.match(_normalize(cell)) for cell in nonempty)
                    and any(_header_kind(cell) in ('name', 'article', 'cas', 'article_or_cas', 'quantity')
                            for cell in nonempty)):
                # A second quotation with an unsupported layout must not disappear.
                return None
            continue
        first = next(value for value in cells if value)
        if _FOOTER.fullmatch(first):
            continue
        if _TERMS.match(first) and sum(bool(value) for value in cells) == 1:
            columns = {}
            continue
        # Tab-delimited representations preserve internal gaps. An extra
        # nonempty column or missing internal separator makes alignment unsafe.
        if len(cells) != len(header):
            return None
        item = _make_item(cells, header, columns, page=page)
        if item is None:
            # In particular, keep the model responsible for alternative offers
            # whose price is present but product identity isn't clear.
            return None
        if sheet is not None:
            item['sheet'] = sheet
        if include_locator or sheet is not None:
            item['row'] = row_number
        items.append(item)
    return items


def explicit_table_items(text: str, *, numbered_rows: bool = False,
                         page: int | None = None, include_locator: bool = False) -> list[dict[str, Any]] | None:
    """Recognize a native tab/CSV table with intact columns, or defer to the model."""
    lines = text.splitlines()
    if numbered_rows:
        lines = [line.partition('\t')[2] if re.match(r'^\d+\t', line) else line for line in lines]
    for delimiter in ('\t', ';', ','):
        if not any(delimiter in line for line in lines):
            continue
        try:
            matrix = list(csv.reader(io.StringIO('\n'.join(lines)), delimiter=delimiter, strict=True))
        except csv.Error:
            continue
        items = _matrix_items(matrix, page=page, include_locator=include_locator)
        if items:
            return items
        if items is None:
            return None
    return None


def explicit_workbook_items(data: bytes) -> list[dict[str, Any]] | None:
    """Read visible workbook tables without model-dependent column reconstruction."""
    try:
        with ZipFile(io.BytesIO(data)) as archive:
            members = archive.infolist()
            if (len(members) > 10000 or sum(item.file_size for item in members) > 100 * 1024 * 1024
                    or any('vbaProject' in item.filename for item in members)):
                return None
        book = load_workbook(io.BytesIO(data), read_only=True, data_only=False, keep_links=False)
        try:
            items: list[dict[str, Any]] = []
            for sheet in book.worksheets:
                if sheet.sheet_state != 'visible':
                    continue
                if (sheet.max_column or 0) > 100 or (sheet.max_row or 0) > 1000:
                    return None
                matrix = []
                for number, cells in enumerate(sheet.iter_rows(), start=1):
                    if number > 1000 or len(cells) > 100:
                        return None
                    matrix.append([string_value(cell) for cell in cells])
                result = _matrix_items(matrix, sheet=sheet.title)
                if result is None:
                    return None
                items.extend(result)
            return items or None
        finally:
            book.close()
    except (BadZipFile, InvalidFileException, KeyError, ValueError, OSError, ParseError, DefusedXmlException):
        return None
