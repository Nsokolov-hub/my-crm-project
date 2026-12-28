"""Generate safe, local office documents from a visible assistant answer."""

import io
import re
from typing import Annotated, Literal
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile

from fastapi import APIRouter
from fastapi.responses import Response
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font
from pydantic import StringConstraints

from app.assistant.chat import ConversationRef
from app.assistant.history import history_key
from app.core.db import DB
from app.core.security import Actor, require_permission
from app.core.service import audit

router = APIRouter()


class ExportInput(ConversationRef):
    format: Literal['docx', 'xlsx']
    text: Annotated[str, StringConstraints(min_length=1, max_length=15_000)]


def clean_text(value: str) -> str:
    return re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]', '', value)


def docx(text: str) -> bytes:
    content = ''.join(f'<w:p><w:r><w:t xml:space="preserve">{escape(line)}</w:t></w:r></w:p>'
                      for line in clean_text(text).splitlines())
    buffer = io.BytesIO()
    with ZipFile(buffer, 'w', ZIP_DEFLATED) as archive:
        archive.writestr('[Content_Types].xml', '''<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>''')
        archive.writestr('_rels/.rels', '''<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>''')
        archive.writestr('word/document.xml', '<?xml version="1.0" encoding="UTF-8"?>' +
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            f'<w:body>{content}<w:sectPr/></w:body></w:document>')
    return buffer.getvalue()


def xlsx(text: str) -> bytes:
    workbook = Workbook()
    sheet = workbook.active
    assert sheet is not None
    sheet.title = 'Ответ ИИ'
    for line in clean_text(text).splitlines():
        values = [cell.strip() for cell in line.strip('|').split('|')] if '|' in line else [line]
        if values and all(re.fullmatch(r'\s*:?-{2,}:?\s*', value) for value in values):
            continue
        sheet.append(values)
        for cell in sheet[sheet.max_row]:
            # User/model-provided content is text, including Excel formula prefixes.
            cell.data_type = 's'
            cell.alignment = Alignment(wrap_text=True, vertical='top')
            if sheet.max_row == 1:
                cell.font = Font(bold=True)
    for column in sheet.columns:
        width = min(80, max(15, max(len(str(cell.value or '')) for cell in column) + 2))
        sheet.column_dimensions[column[0].column_letter].width = width
    buffer = io.BytesIO()
    workbook.save(buffer)
    return buffer.getvalue()


@router.post('/chat/export')
def export_answer(body: ExportInput, db: DB, user: Actor) -> Response:
    history_key(db, user, body)
    if body.scope != 'general':
        request_id = body.context_id if body.scope == 'request' else body.request_id
        require_permission(db, user, 'exports.download', request_id)
    if body.format == 'docx':
        content = docx(body.text)
        media_type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    else:
        content = xlsx(body.text)
        media_type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    audit(db, user, 'assistant_dialog', body.thread_id or user.id, 'exported', after={'format': body.format})
    return Response(content=content, media_type=media_type, headers={
        'Content-Disposition': f'attachment; filename="assistant-answer.{body.format}"',
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    })
