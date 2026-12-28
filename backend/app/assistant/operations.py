"""Aggregate operational telemetry for the existing CRM/AI deployment."""

from fastapi import APIRouter
from sqlalchemy import func, select

from app.assistant.access import require_manager
from app.assistant.inference import configured
from app.assistant.models import AssistantDocument, QuoteAnalysisFile
from app.core.config import settings
from app.core.db import DB
from app.core.models import OutboxEvent
from app.core.security import Actor
from app.customs.models import CustomsBatch, CustomsRow

router = APIRouter()


@router.get('/operations/metrics')
def operation_metrics(db: DB, user: Actor) -> dict:
    require_manager(user)
    counts = {}
    for name, column in (('chat_documents', AssistantDocument.status), ('quotes', QuoteAnalysisFile.status),
                         ('customs_imports', CustomsBatch.import_status), ('customs_checks', CustomsRow.check_status)):
        counts[name] = {status: total for status, total in db.execute(select(column, func.count()).group_by(column))}
    counts['monthly_reports'] = {status: total for status, total in db.execute(
        select(OutboxEvent.status, func.count()).where(OutboxEvent.kind == 'analytics.procurement_report')
        .group_by(OutboxEvent.status))}
    return {'model_configured': configured(), 'chat_parallelism': settings.crm_ai_chat_parallelism,
            'document_max_bytes': settings.crm_ai_document_max_bytes,
            'document_max_files': settings.crm_ai_document_max_files, 'queues': counts}
