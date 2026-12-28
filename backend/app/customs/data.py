"""Import originals without silently dropping incomplete products; evaluate only grounded facts."""

import csv
import io
import re
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
from zipfile import ZipFile

from defusedxml.ElementTree import fromstring
from openpyxl import load_workbook

from app.assistant.ocr import pdf_page_count, pdf_page_source, recognize_table
from app.core.db import utcnow
from app.core.errors import DomainError

FIELDS = {
    'row_number': '№ исходной строки', 'name_ru': 'Наименование на русском',
    'name_en': 'Наименование на английском', 'trade_name': 'Торговое наименование',
    'manufacturer': 'Производитель', 'brand': 'Бренд', 'article': 'Артикул', 'cas': 'CAS',
    'product_type': 'Тип товара', 'description': 'Описание', 'formula': 'Химическая формула',
    'chemical_name': 'Химическое наименование', 'synonyms': 'Синонимы', 'composition': 'Состав',
    'purity': 'Концентрация / чистота', 'physical_form': 'Физическая форма',
    'appearance': 'Цвет / внешний вид', 'use': 'Область применения', 'packaging': 'Фасовка',
    'quantity': 'Количество упаковок', 'net_weight': 'Масса нетто', 'package_type': 'Тип упаковки',
    'country': 'Страна происхождения', 'storage': 'Условия хранения',
    'transport': 'Условия транспортировки', 'hazard': 'Сведения об опасности', 'sds': 'SDS', 'coa': 'CoA',
    'image': 'Подтверждённое изображение', 'notes': 'Примечания',
}
BASIC_COLUMNS = ['row_number', 'name_ru', 'name_en', 'manufacturer', 'brand', 'packaging', 'quantity',
                 'article', 'cas', 'description', 'formula', 'chemical_name', 'synonyms', 'use', 'notes']
CRITICAL_FIELDS = {'manufacturer', 'article', 'cas', 'product_type', 'formula', 'composition', 'purity',
                   'physical_form', 'appearance', 'net_weight', 'country', 'storage', 'transport', 'hazard',
                   'sds', 'coa', 'image'}
MAX_ROWS = 1000
MAX_TEXT = 4000
CAS = re.compile(r'\b[0-9]{2,7}-[0-9]{2}-[0-9]\b')
MIXTURE = re.compile(r'\b(?:смесь|раствор|mixture|solution|blend|mix)\b', re.I)


def cas_valid(value: str) -> bool:
    if not CAS.fullmatch(value):
        return False
    digits = value.replace('-', '')
    return sum(int(digit) * i for i, digit in enumerate(reversed(digits[:-1]), 1)) % 10 == int(digits[-1])


def normalize(value: str) -> str:
    if value.strip() == '№':
        return 'номер'
    return ' '.join(re.sub(r'[^\w]+', ' ', value.casefold().replace('ё', 'е')).split())


ALIASES = {
    'row_number': ['№', '№ п/п', 'номер', 'номер строки', '№ строки', 'строка', 'no', 'n', 'number'],
    'name_ru': ['наименование', 'наименование товара', 'название', 'русское наименование', 'наименование рус',
                'наименование ру', 'название на русском', 'русскоязычное наименование', 'товар'],
    'name_en': ['english name', 'name en', 'product name', 'description en', 'наименование англ',
                'англоязычное наименование', 'название на английском', 'name'],
    'manufacturer': ['manufacturer', 'производитель или бренд', 'производитель бренд', 'изготовитель', 'марка'],
    'brand': ['brand'], 'article': ['артикул товара', 'каталожный номер', 'catalog no', 'cat no', 'catalog number', 'article'],
    'cas': ['номер cas', 'cas no', 'cas number', 'cas №'],
    'identifier': ['артикул или cas', 'артикул cas', 'cas артикул', 'идентификатор', 'артикул или номер cas'],
    'description': ['описание товара', 'описание продукта', 'description'],
    'formula': ['формула', 'molecular formula', 'chemical formula'],
    'chemical_name': ['химическое название', 'chemical name', 'химическое название и синонимы',
                      'химическое наименование и синонимы'], 'synonyms': ['synonyms'],
    'use': ['назначение', 'применение', 'application', 'uses'],
    'packaging': ['упаковка', 'фасовка товара', 'pack', 'packaging', 'pack size', 'packsize'],
    'quantity': ['количество', 'кол во', 'кол во упаковок', 'qty', 'quantity'],
    'notes': ['замечания', 'комментарий', 'примечание', 'notes'],
}
HEADERS = {normalize(label): field for field, labels in ALIASES.items() for label in labels if normalize(label)}
HEADERS.update({normalize(label): field for field, label in FIELDS.items()})


def text_value(value: Any) -> str:
    if value is None:
        return ''
    if isinstance(value, datetime):
        return value.isoformat()
    result = str(value).strip()
    if len(result) > MAX_TEXT:
        raise DomainError('CUSTOMS_FIELD_LENGTH', f'Сократите содержимое ячейки до {MAX_TEXT} символов.', 422)
    return result


def fields_from_values(values: list[str], headers: dict[int, str]) -> dict[str, str]:
    fields: dict[str, str] = {}
    for index, key in headers.items():
        value = values[index] if index < len(values) else ''
        if not value:
            continue
        if key == 'identifier':
            matches = CAS.findall(value)
            if matches:
                fields['cas'] = ', '.join(matches)
                article = CAS.sub('', value).strip(' ;,/()')
                if article:
                    fields['article'] = article
            else:
                fields['article'] = value
        elif key in fields and fields[key] != value:
            fields[key] += ' / ' + value
        else:
            fields[key] = value
    return fields


def rows_from_matrix(matrix: list[list[str]], label: str) -> list[dict[str, Any]]:
    header: dict[int, str] = {}
    labels: list[str] = []
    rows: list[dict[str, Any]] = []
    first = next((i for i, cells in enumerate(matrix) if any(cells)), None)
    if first is None:
        return []
    for i, cells in enumerate(matrix[:25]):
        matches = {n: HEADERS[normalize(cell)] for n, cell in enumerate(cells) if normalize(cell) in HEADERS}
        if len(set(matches.values())) >= 2 and {'name_ru', 'name_en', 'cas', 'article', 'identifier'} & set(matches.values()):
            header, labels, first = matches, cells, i + 1
            break
    for number, cells in enumerate(matrix[first:], first + 1):
        if not any(cells) or (labels and cells == labels):
            continue
        fields = fields_from_values(cells, header) if header else {'name_ru': ' | '.join(v for v in cells if v)}
        fields.setdefault('row_number', str(number))
        fields = {k: text_value(v) for k, v in fields.items()}
        rows.append({'fields': fields, 'original': {'label': label, 'row': number, 'columns': labels,
                     'values': cells, 'unstructured': not bool(header)}})
    return rows


def parse_file(data: bytes, filename: str) -> list[dict[str, Any]]:
    suffix = Path(filename).suffix.lower()
    rows: list[dict[str, Any]] = []
    if suffix == '.xlsx':
        book = load_workbook(io.BytesIO(data), read_only=True, data_only=True, keep_links=False)
        try:
            for sheet in book.worksheets:
                if sheet.sheet_state != 'visible':
                    continue
                if (sheet.max_column or 0) > 100 or (sheet.max_row or 0) > MAX_ROWS + 25:
                    raise DomainError('CUSTOMS_TABLE_LIMIT', 'Не более 1000 позиций и 100 столбцов в комплекте.', 422)
                matrix: list[list[str]] = []
                for cells in sheet.iter_rows(values_only=True):
                    if len(matrix) >= MAX_ROWS + 25 or len(cells) > 100:
                        raise DomainError('CUSTOMS_TABLE_LIMIT', 'Превышен размер таблицы.', 422)
                    matrix.append([text_value(cell) for cell in cells])
                rows.extend(rows_from_matrix(matrix, f'{filename} · {sheet.title}'))
        finally:
            book.close()
    elif suffix == '.docx':
        with ZipFile(io.BytesIO(data)) as archive:
            document = fromstring(archive.read('word/document.xml'))
        w = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
        tables = list(document.iter(w + 'tbl'))
        for number, table in enumerate(tables, 1):
            matrix = [[text_value(' '.join(t.text or '' for t in cell.iter(w + 't')))
                       for cell in row.findall(w + 'tc')] for row in table.findall(w + 'tr')]
            rows.extend(rows_from_matrix(matrix, f'{filename} · таблица {number}'))
        if not tables:
            matrix = [[text_value(' '.join(t.text or '' for t in p.iter(w + 't')))] for p in document.iter(w + 'p')]
            rows = rows_from_matrix(matrix, filename)
    elif suffix == '.csv':
        source = data.decode('utf-8-sig')
        try:
            dialect = csv.Sniffer().sniff(source[:8192], delimiters=',;\t')
        except csv.Error:
            dialect = csv.excel
        matrix = [[text_value(v) for v in cells] for cells in csv.reader(io.StringIO(source), dialect)]
        rows = rows_from_matrix(matrix, filename)
    elif suffix == '.pdf':
        with TemporaryDirectory(prefix='crm-customs-') as folder:
            path = Path(folder) / 'source.pdf'
            path.write_bytes(data)
            pages = pdf_page_count(path)
            if pages > 40:
                raise DomainError('CUSTOMS_PDF_LENGTH', 'Разделите PDF на файлы до 40 страниц.', 422)
            for page in range(1, pages + 1):
                text, image = pdf_page_source(path, page)
                if image is not None:
                    text = recognize_table(image)
                matrix = [[text_value(v) for v in re.split(r'\t+| {2,}', line.strip())] for line in text.splitlines()]
                parsed = rows_from_matrix(matrix, f'{filename} · стр. {page}')
                for row in parsed:
                    row['original']['ocr_or_pdf'] = True
                rows.extend(parsed)
    else:
        raise DomainError('CUSTOMS_FILE_TYPE', 'Выберите XLSX, DOCX, PDF или CSV.', 422)
    if not rows or len(rows) > MAX_ROWS:
        raise DomainError('CUSTOMS_ROW_COUNT', 'В комплекте должно быть от 1 до 1000 позиций.', 422)
    return rows


def evidence(label: str, *, kind: str = 'input', url: str | None = None, fields: list[str] | None = None,
             scope: str = 'product', details: str | None = None) -> dict[str, Any]:
    return {'label': label, 'kind': kind, 'url': url, 'fields': fields or [], 'scope': scope,
            'details': details, 'checked_at': utcnow().isoformat()}


def validate_fields(fields: dict[str, str], original: dict[str, Any]) -> list[dict[str, str]]:
    issues: list[dict[str, str]] = []

    def add(code: str, message: str, field: str, severity: str = 'missing') -> None:
        issues.append({'code': code, 'message': message, 'field': field, 'severity': severity})

    if not (fields.get('name_ru') or fields.get('name_en')):
        add('NO_NAME', 'Укажите наименование продукта.', 'name_ru')
    if not (fields.get('article') or fields.get('cas')):
        add('NO_IDENTIFIER', 'Необходимо уточнить артикул или CAS у поставщика.', 'article')
    if fields.get('cas') and not cas_valid(fields['cas']):
        add('CAS_INVALID', 'CAS имеет неверный формат или контрольную цифру либо содержит несколько номеров.', 'cas', 'conflict')
    for key in ('manufacturer', 'packaging', 'quantity', 'description'):
        if not fields.get(key):
            add('NO_' + key.upper(), f'Уточните поле «{FIELDS[key]}».', key)
    pack = fields.get('packaging', '')
    if pack and (not re.search(r'[a-zа-яёµμ%]', pack, re.I) or re.search(r'\?|(?:\d\s*/\s*\d)', pack)):
        add('PACK_UNCLEAR', 'Фасовка или единица измерения неоднозначна.', 'packaging', 'conflict')
    qty = fields.get('quantity', '')
    if qty and not re.fullmatch(r'\d+(?:[.,]\d+)?', qty):
        add('QUANTITY_UNCLEAR', 'Уточните число упаковок и единицу измерения.', 'quantity', 'conflict')
    elif qty and float(qty.replace(',', '.')) <= 0:
        add('QUANTITY_UNCLEAR', 'Количество упаковок должно быть положительным.', 'quantity', 'conflict')
    identity = ' '.join(fields.get(key, '') for key in ('name_ru', 'name_en', 'product_type', 'composition'))
    if MIXTURE.search(identity) and fields.get('formula'):
        add('MIXTURE_FORMULA', 'Для смеси проверьте применимость указанной формулы.', 'formula', 'conflict')
    if original.get('unstructured') or original.get('ocr_or_pdf'):
        add('IMPORT_CHECK', 'Сверьте распознанную строку с исходным документом.', 'name_ru', 'warning')
    original_fields = original.get('fields') or {}
    # The original may explicitly mark an inconsistency; retain it pending review.
    notes = ' '.join((fields.get('notes', ''), str(original_fields.get('notes', ''))))
    if re.search(r'\b(?:противореч|несоответ|уточни|неоднознач|conflict|mismatch)', notes, re.I):
        add('SOURCE_WARNING', 'В исходном перечне отмечены вопросы. Уточните их при проверке.', 'notes', 'warning')
    if not fields.get('image'):
        add('NO_IMAGE', 'Подтверждённое изображение не найдено.', 'image', 'info')
    if not fields.get('sds') and not fields.get('coa'):
        add('NO_DOCUMENTATION', 'Не приложены SDS или CoA; проверьте необходимость документов.', 'sds', 'warning')
    return issues


def initial_row(fields: dict[str, str], original: dict[str, Any]) -> dict[str, Any]:
    original = {**original, 'fields': dict(fields)}
    return {'fields': fields, 'original': original,
            'sources': [evidence(str(original['label']), fields=list(fields), details=f"Строка {original.get('row', '')}")],
            'issues': validate_fields(fields, original)}
