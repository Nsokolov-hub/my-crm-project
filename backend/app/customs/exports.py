"""Broker documents. All text is literal; unresolved rows remain in both draft formats."""

import base64
import csv
import io
from xml.etree.ElementTree import Element, SubElement, tostring
from zipfile import ZIP_DEFLATED, ZipFile

from openpyxl import Workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from PIL import Image

from app.customs.data import FIELDS
from app.customs.models import CustomsBatch, CustomsRow


def row_status(row: CustomsRow) -> str:
    if row.review_status == 'reviewed':
        return 'Проверено сотрудником'
    if any(i['severity'] == 'conflict' for i in row.issues):
        return 'Противоречие'
    if row.check_status in ('queued', 'processing'):
        return 'Обработка'
    return 'Требует проверки'


def stage(batch: CustomsBatch) -> str:
    return {'ready': 'Готов к передаче брокеру', 'sent': 'Передан брокеру'}.get(
        batch.stage, 'ЧЕРНОВИК — требуется проверка перед передачей')


def cells(batch: CustomsBatch, row: CustomsRow) -> list[str]:
    return [*[row.fields.get(k, '') for k in batch.columns], row_status(row), stage(batch), row.resolution or '']


def headed(batch: CustomsBatch) -> list[str]:
    return [*[FIELDS[k] for k in batch.columns], 'Статус проверки', 'Статус комплекта', 'Решение сотрудника']


def xlsx(batch: CustomsBatch, rows: list[CustomsRow]) -> bytes:
    book = Workbook()
    sheet = book.active
    assert sheet is not None
    sheet.title = 'Товары'
    table_rows = [headed(batch), *[cells(batch, row) for row in rows]]
    source_rows = [['№ строки', 'Источник', 'Категория', 'Уровень', 'Ссылка', 'Поля', 'Сведения', 'Дата']]
    issue_rows = [['№ строки', 'Поле', 'Тип', 'Сообщение', 'Решение сотрудника']]
    missing_rows = [['№ строки', 'Поле', 'Что уточнить']]
    review_rows = [['Комплект', batch.title], ['Статус', stage(batch)], ['Количество строк', str(len(rows))],
                   ['№ строки', 'Статус', 'Проверил (ID)', 'Дата проверки', 'Решение']]
    originals = [['№ строки', 'Источник', 'Исходная строка', 'Колонка или поле', 'Исходное значение']]
    for row in rows:
        number = row.fields.get('row_number', str(row.position))
        for source in row.sources:
            source_rows.append([number, source.get('label', ''), source.get('kind', ''), source.get('scope', ''),
                source.get('url') or '', ', '.join(FIELDS.get(key, key) for key in source.get('fields', [])),
                source.get('details') or '', source.get('checked_at', '')])
        for issue in row.issues:
            record = [number, FIELDS.get(issue['field'], issue['field']), issue['severity'], issue['message'], row.resolution or '']
            issue_rows.append(record)
            if issue['severity'] in ('missing', 'warning'):
                missing_rows.append([number, record[1], issue['message']])
        review_rows.append([number, row_status(row), row.reviewer_id or '', str(row.reviewed_at or ''), row.resolution or ''])
        raw = row.original
        if raw.get('values'):
            for col, value in enumerate(raw['values']):
                columns = raw.get('columns') or []
                label = columns[col] if col < len(columns) and columns[col] else str(col + 1)
                originals.append([number, raw.get('label', ''), str(raw.get('row', '')), label, value])
        else:
            for key, value in raw.get('fields', {}).items():
                originals.append([number, raw.get('label', ''), str(raw.get('row', '')), FIELDS.get(key, key), value])
    for target, values in ((sheet, table_rows), (book.create_sheet('Источники'), source_rows),
        (book.create_sheet('Ошибки и противоречия'), issue_rows), (book.create_sheet('Недостающие сведения'), missing_rows),
        (book.create_sheet('Информация о проверке'), review_rows), (book.create_sheet('Исходные строки'), originals)):
        for row_idx, values_row in enumerate(values, 1):
            for col_idx, value in enumerate(values_row, 1):
                cell = target.cell(row_idx, col_idx, ILLEGAL_CHARACTERS_RE.sub('', str(value or ''))[:32767])
                cell.data_type = 's'  # Never interpret supplier-provided values as Excel formulas.
                cell.alignment = Alignment(vertical='top', wrap_text=True)
                if row_idx == 1:
                    cell.fill = PatternFill('solid', fgColor='25475F')
                    cell.font = Font(color='FFFFFF', bold=True)
        target.freeze_panes = 'A2'
        target.auto_filter.ref = target.dimensions
        for index in range(1, target.max_column + 1):
            target.column_dimensions[get_column_letter(index)].width = 13 if index == 1 else 30
    stream = io.BytesIO()
    book.save(stream)
    book.close()
    return stream.getvalue()


W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'


def word(batch: CustomsBatch, rows: list[CustomsRow]) -> bytes:
    document = Element('w:document', {'xmlns:w': W,
        'xmlns:r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
        'xmlns:wp': 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
        'xmlns:a': 'http://schemas.openxmlformats.org/drawingml/2006/main',
        'xmlns:pic': 'http://schemas.openxmlformats.org/drawingml/2006/picture'})
    body = SubElement(document, 'w:body')
    images: list[bytes] = []

    def paragraph(parent: Element, text: str, *, bold: bool = False) -> None:
        p = SubElement(parent, 'w:p')
        run = SubElement(p, 'w:r')
        if bold:
            SubElement(SubElement(run, 'w:rPr'), 'w:b')
        node = SubElement(run, 'w:t', {'xml:space': 'preserve'})
        node.text = ''.join(ch for ch in text if ord(ch) >= 32 or ch in '\n\t\r')

    def photo(row: CustomsRow) -> None:
        if row.review_status != 'reviewed' or not row.fields.get('image'):
            return
        source = next((s for s in reversed(row.sources) if s.get('kind') == 'accepted_image_candidate'
                       and 'image' in s.get('fields', []) and s.get('image_url') == row.fields['image']), None)
        if not source or not source.get('image_jpeg'):
            return
        try:
            raw = base64.b64decode(source['image_jpeg'], validate=True)
            if len(raw) > 200_000:
                return
            with Image.open(io.BytesIO(raw)) as image:
                if image.format != 'JPEG' or image.width * image.height > 102_400:
                    return
                width, height = image.size
        except (ValueError, OSError):
            return
        images.append(raw)
        index = len(images)
        scale = min(320 / max(width, height), 1)
        cx, cy = str(int(width * scale * 9525)), str(int(height * scale * 9525))
        run = SubElement(SubElement(body, 'w:p'), 'w:r')
        inline = SubElement(SubElement(run, 'w:drawing'), 'wp:inline')
        SubElement(inline, 'wp:extent', {'cx': cx, 'cy': cy})
        SubElement(inline, 'wp:docPr', {'id': str(index), 'name': f'Фото {index}'})
        graphic_data = SubElement(SubElement(inline, 'a:graphic'), 'a:graphicData',
            {'uri': 'http://schemas.openxmlformats.org/drawingml/2006/picture'})
        pic = SubElement(graphic_data, 'pic:pic')
        nv = SubElement(pic, 'pic:nvPicPr')
        SubElement(nv, 'pic:cNvPr', {'id': str(index), 'name': f'image{index}.jpg'})
        SubElement(nv, 'pic:cNvPicPr')
        fill = SubElement(pic, 'pic:blipFill')
        SubElement(fill, 'a:blip', {'r:embed': f'rIdImage{index}'})
        SubElement(SubElement(fill, 'a:stretch'), 'a:fillRect')
        shape = SubElement(pic, 'pic:spPr')
        transform = SubElement(shape, 'a:xfrm')
        SubElement(transform, 'a:off', {'x': '0', 'y': '0'})
        SubElement(transform, 'a:ext', {'cx': cx, 'cy': cy})
        SubElement(SubElement(shape, 'a:prstGeom', {'prst': 'rect'}), 'a:avLst')
        paragraph(body, 'Изображение, проверенное сотрудником. Источник: ' + (source.get('url') or ''))


    paragraph(body, batch.title, bold=True)
    paragraph(body, stage(batch), bold=True)
    for row in rows:
        number = row.fields.get('row_number', str(row.position))
        paragraph(body, f'{number}. {row.fields.get("name_ru") or row.fields.get("name_en") or "Позиция"}', bold=True)
        paragraph(body, row_status(row))
        for key in batch.columns:
            if key != 'row_number':
                paragraph(body, f'{FIELDS[key]}: {row.fields.get(key) or "Не указано"}')
        photo(row)
        for issue in row.issues:
            paragraph(body, f'Проверка: {issue["message"]}')
        for source in row.sources:
            paragraph(body, f'Источник: {source.get("label", "")} {source.get("url") or ""} ({source.get("scope", "")})')
        if row.resolution:
            paragraph(body, 'Решение сотрудника: ' + row.resolution)
    section = SubElement(body, 'w:sectPr')
    SubElement(section, 'w:pgSz', {'w:w': '11906', 'w:h': '16838'})
    SubElement(section, 'w:pgMar', {'w:top': '900', 'w:right': '900', 'w:bottom': '900', 'w:left': '900'})
    stream = io.BytesIO()
    with ZipFile(stream, 'w', compression=ZIP_DEFLATED) as archive:
        archive.writestr('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Default Extension="jpg" ContentType="image/jpeg"/>'
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            '</Types>')
        archive.writestr('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
            '</Relationships>')
        archive.writestr('word/document.xml', tostring(document, encoding='utf-8', xml_declaration=True))
        if images:
            rels = Element('Relationships', {'xmlns': 'http://schemas.openxmlformats.org/package/2006/relationships'})
            for index, data in enumerate(images, 1):
                SubElement(rels, 'Relationship', {'Id': f'rIdImage{index}',
                    'Type': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
                    'Target': f'media/image{index}.jpg'})
                archive.writestr(f'word/media/image{index}.jpg', data)
            archive.writestr('word/_rels/document.xml.rels', tostring(rels, encoding='utf-8', xml_declaration=True))
    return stream.getvalue()


def render_export(batch: CustomsBatch, rows: list[CustomsRow], format: str) -> tuple[bytes, str]:
    if format == 'xlsx':
        return xlsx(batch, rows), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    if format == 'docx':
        return word(batch, rows), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    stream = io.StringIO()
    writer = csv.writer(stream, delimiter=';')
    writer.writerow(headed(batch))
    for row in rows:
        writer.writerow(["'" + v if v.lstrip().startswith(('=', '+', '-', '@')) else v for v in cells(batch, row)])
    return stream.getvalue().encode('utf-8-sig'), 'text/csv; charset=utf-8'
