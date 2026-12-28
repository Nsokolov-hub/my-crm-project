"""Read-only tools backed by the same registries and sales report as the CRM screens."""

import re
from calendar import monthrange
from datetime import date, datetime, time, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo

from sqlalchemy import func, or_, select

from app.analytics.summary import report_data
from app.business.cashflow import visible_query
from app.business.models import CalendarEntry, EmployeeAbsence, SupplierOrder, SupplierOrderLine
from app.business.reports import sales_by_manager
from app.commerce.models import Approval, CommercialDocument, Execution, Payment, Wave
from app.communication.models import Chat, ChatMember, FileRecord
from app.communication.notifications import notification_scope
from app.core.config import settings
from app.core.db import utcnow
from app.core.errors import DomainError
from app.core.models import AppSetting, Notification, User
from app.core.security import can, client_predicate, request_predicate, scope_for, wave_predicate
from app.crm.models import Call, Contact, Counterparty, Request, RequestItem, RestrictedSubstance
from app.crm.restrictions import canonical

MONTHS = 'январ феврал март апрел ма[йяе] июн июл август сентябр октябр ноябр декабр'.split()
SALES = re.compile(r'продаж|выручк|продал|оборот|валов\w* прибыл', re.I)


def period(question: str) -> tuple[date, date]:
    today = utcnow().astimezone(ZoneInfo(settings.company_timezone)).date()
    q = question.lower()
    dates = re.findall(r'\b\d{2}\.\d{2}\.20\d\d\b|\b20\d\d-\d\d-\d\d\b', q)
    if dates:
        try:
            days = [datetime.strptime(d, '%d.%m.%Y' if '.' in d else '%Y-%m-%d').date() for d in dates]
            if days[0] > days[-1]:
                raise ValueError
            return days[0], days[-1] if len(days) > 1 or not re.search(r'\bс\s+\d', q) else today
        except ValueError:
            raise DomainError('AI_DATES', 'Проверьте даты начала и конца периода.') from None
    previous = bool(re.search('прошл|предыдущ', q))
    if 'вчера' in q:
        return (today - timedelta(days=1),) * 2
    if 'сегодня' in q:
        return today, today
    if m := re.search(r'\b(\d{1,3})\s+(дн|сут)', q):
        return today - timedelta(days=max(0, int(m[1])-1)), today
    if 'недел' in q:
        start = today - timedelta(days=today.weekday() + 7*previous)
        return start, start+timedelta(days=6) if previous else today
    year = re.search(r'\b20\d\d\b', q)
    y = int(year[0]) if year else today.year
    for i, pattern in enumerate(MONTHS, 1):
        if re.search(r'\b'+pattern, q):
            return date(y, i, 1), date(y, i, monthrange(y, i)[1])
    if 'квартал' in q:
        quarter = re.search(r'([1-4])(?:-й)?\s*квартал', q)
        index = int(quarter[1])-1 if quarter else (today.month-1)//3-previous
        y, month = y+index//4, 3*(index%4)+1
        return date(y, month, 1), date(y, month+2, monthrange(y, month+2)[1])
    if 'за всё время' in q or 'за все время' in q:
        return date(2000, 1, 1), today
    if year or re.search(r'\bгод|года\b', q):
        y -= int(previous and not year)
        return date(y, 1, 1), date(y, 12, 31) if year or previous else today
    if previous and 'месяц' in q:
        end = today.replace(day=1)-timedelta(days=1)
        return end.replace(day=1), end
    return today.replace(day=1), today


def sales_answer(db, user, messages):
    from app.assistant.chat import AssistantChatReply, AssistantChatSource

    q = messages[-1].content
    if not (SALES.search(q) and re.search(r'менеджер|сотрудник|статистик|рейтинг|отч[её]т|лидир|кто|выручк', q, re.I)
            or len(messages) > 2 and SALES.search(messages[-3].content)
            and re.match(r'^(а )?(за |в |с |вчера|сегодня)', q, re.I)):
        return None
    if not can(db, user, 'analytics.read'):
        return AssistantChatReply(answer='Для отчёта по менеджерам требуется право «Аналитика».', sources=[])
    start, end = period(q)
    zone = ZoneInfo(settings.company_timezone)
    counts = db.execute(select(User.name, func.count(Request.id)).select_from(Request).join(
        User, User.id == Request.owner_id).where(
            request_predicate(db, user), ~Request.is_test,
            Request.sale_confirmed_at >= datetime.combine(start, time.min, zone),
            Request.sale_confirmed_at < datetime.combine(end+timedelta(days=1), time.min, zone)
        ).group_by(User.id, User.name).order_by(func.count(Request.id).desc(), User.name)).all()
    lines = [f'**Продажи по менеджерам · {start:%d.%m.%Y} — {end:%d.%m.%Y}**',
             f'Подтверждено заявок в доступной выборке без тестовых — {sum(n for _, n in counts)}.']
    lines += [f'• {name} — {count}' for name, count in counts]
    href = '/analytics'
    if can(db, user, 'finance.profit.read'):
        href += '/sales-managers'
        report = sales_by_manager(db, user, start, end)
        if report['items']:
            lines.append('\n**Принятые позиции без отмен** · выручка без НДС / валовая прибыль')
            for row in sorted(report['items'], key=lambda r: (r['currency'], -Decimal(r['sale_net']))):
                lines.append(f"• {row['manager']} — {Decimal(row['sale_net']):,.2f} / "
                             f"{Decimal(row['gross_profit']):,.2f} {row['currency']}")
    else:
        lines.append('Финансовые показатели доступны с правом «Плановая доходность».')
    text = '\n'.join(lines)
    if len(text) > 3900:
        text = text[:3900].rsplit('\n', 1)[0]+'\nПолный список — в отчёте.'
    return AssistantChatReply(answer=text, sources=[AssistantChatSource(label='Аналитика продаж', href=href)])


def enrich(db, user, question, context):
    from app.assistant.chat import AssistantChatSource

    q = question.lower()
    code = re.search(r'\b[\w.-]*\d[\w.-]*\b', q)
    term = code[0][:100].strip('.-') if code else ''

    def add(label, path, stmt):
        # Keep large snapshots, file keys and personal secrets out of the model's input.
        rows = db.execute(stmt.limit(13)).mappings().all()
        context.tables[label] = [dict(row) for row in rows[:12]]
        if len(rows) > 12:
            context.record['контекст_ограничен'] = True
        context.sources.append(AssistantChatSource(label=label.replace('_', ' ').capitalize(), href=path))

    visible = select(Request.id).where(request_predicate(db, user), ~Request.is_test)
    if can(db, user, 'requests.read'):
        for pattern, label, path, model, fields in (
            (r'документ|сч[её]т|накладн|выставлен|кп\b', 'документы', '/documents', CommercialDocument,
             [CommercialDocument.number, CommercialDocument.kind, CommercialDocument.status,
              CommercialDocument.total, CommercialDocument.currency, CommercialDocument.valid_until]),
            ('оплат|плат[её]ж|поступлен', 'оплаты', '/payments', Payment,
             [Payment.number, Payment.status, Payment.amount, Payment.currency, Payment.payment_date]),
            ('согласован|согласовать|на утвержд', 'согласования', '/approvals', Approval,
             [Approval.status, Approval.decided_at, User.name.label('руководитель')]),
            ('исполнен|отгруз|достав', 'исполнение', '/requests', Execution,
             [Execution.quantity, Execution.cancelled_quantity, Execution.unit, RequestItem.article]),
        ):
            if re.search(pattern, q):
                stmt = select(Request.number.label('заявка'), Counterparty.name.label('клиент'),
                              model.created_at, *fields).select_from(model).join(
                    Request, Request.id == model.request_id).join(Counterparty, Counterparty.id == Request.client_id)
                if model is Approval:
                    stmt = stmt.join(User, User.id == Approval.reviewer_id)
                if model is Execution:
                    stmt = stmt.join(RequestItem, RequestItem.id == Execution.item_id)
                add(label, path, stmt.where(model.request_id.in_(visible)).order_by(model.created_at.desc()))
        if re.search('волн|логистик|достав|отгруз|поставк', q):
            add('волны', '/waves', select(Wave.number, Wave.kind, Wave.status, Wave.route, Wave.departure_date,
                Wave.arrival_date, Counterparty.name.label('поставщик')).select_from(Wave).outerjoin(
                Counterparty, Wave.supplier_id == Counterparty.id).where(~Wave.archived, or_(wave_predicate(db, user), wave_predicate(db, user, 'waves.write')))
                .order_by(Wave.departure_date.desc()))
    if can(db, user, 'catalog.read'):
        if re.search('запре|ограничен|прекурсор|cas', q):
            r = RestrictedSubstance
            stmt = select(r.name, r.cas, r.formula, r.synonyms, r.comment)
            if term:
                stmt = stmt.where(r.cas == canonical(term))
            add('список_запретов', '/restrictions', stmt.order_by(r.name))
        if 'сертификат' in q:
            f = FileRecord
            stmt = select(f.certificate_article, f.name, f.status, f.created_at).where(f.certificate_article_key.is_not(None))
            if term:
                stmt = stmt.where(or_(f.certificate_article.icontains(term, autoescape=True),
                                      f.name.icontains(term, autoescape=True)))
            add('сертификаты', '/certificates', stmt.order_by(f.created_at.desc()))
    if can(db, user, 'clients.read'):
        if 'контакт' in q:
            add('контакты', '/contacts', select(Contact.name, Contact.position, Contact.department,
                Counterparty.name.label('компания'), Contact.email, Contact.phone).join(
                Counterparty, Counterparty.id == Contact.client_id).where(client_predicate(db, user),
                ~Contact.archived, ~Counterparty.archived, Counterparty.client_base == 'working').order_by(Contact.name))
        if re.search('звон|обзвон|позвони', q):
            add('звонки', '/calls', select(Call.occurred_at, Call.result, Call.next_at,
                Counterparty.name.label('клиент'), User.name.label('менеджер')).select_from(Call).join(
                Counterparty, Counterparty.id == Call.client_id).join(User, User.id == Call.author_id).where(
                client_predicate(db, user), ~Call.cancelled).order_by(Call.occurred_at.desc()))
    if 'уведомлен' in q:
        add('уведомления', '/notifications', select(Notification.title, Notification.created_at, Notification.read)
            .where(Notification.user_id == user.id, *notification_scope(db, user)).order_by(Notification.created_at.desc()))
    if re.search('чат|переписк', q) and can(db, user, 'chats.use'):
        stmt = select(Chat.title, Chat.kind, Chat.last_sequence, ChatMember.read_sequence).join(
            ChatMember, Chat.id == ChatMember.chat_id).where(ChatMember.user_id == user.id, ChatMember.active,
            or_(Chat.request_id.is_(None), Chat.request_id.in_(visible)))
        if scope_for(db, user, 'waves.write') != 'all' and scope_for(db, user, 'requests.read') != 'all':
            stmt = stmt.where(or_(Chat.wave_id.is_(None), Chat.wave_id.in_(select(Wave.id).where(Wave.owner_id == user.id))))
        add('мои_чаты', '/chats', stmt.order_by(Chat.created_at.desc()))
    if re.search('отпуск|отсутстви|больничн', q) and can(db, user, 'approvals.decide'):
        add('отсутствия', '/employee-absences', select(User.name, EmployeeAbsence.starts_at, EmployeeAbsence.ends_at)
            .join(User, User.id == EmployeeAbsence.user_id).order_by(EmployeeAbsence.starts_at.desc()))
    if re.search('заказ.*поставщик|закупк', q) and can(db, user, 'procurement.write'):
        hidden = select(SupplierOrderLine.order_id).join(Execution, Execution.id == SupplierOrderLine.execution_id
            ).where(Execution.request_id.not_in(visible))
        add('заказы_поставщикам', '/supplier-orders', select(SupplierOrder.number, SupplierOrder.expected_date,
            SupplierOrder.currency, SupplierOrder.total, Counterparty.name.label('поставщик')).join(
            Counterparty, Counterparty.id == SupplierOrder.supplier_id).where(SupplierOrder.id.not_in(hidden))
            .order_by(SupplierOrder.created_at.desc()))
    if 'календар' in q and re.search('оплат|денеж|плат[её]ж', q):
        c = CalendarEntry
        add('платёжный_календарь', '/payment-calendar', visible_query(db, user).with_only_columns(
            c.direction, c.planned_date, c.actual_date, c.currency, c.amount, c.status).order_by(c.planned_date.desc()))
    if 'настройк' in q and can(db, user, 'admin.settings'):
        add('настройки', '/settings', select(AppSetting.key, AppSetting.version, AppSetting.effective_from)
            .where(AppSetting.status == 'published').order_by(AppSetting.key))
    if re.search(r'ассортимент|номенклатур|причин.*отказ|несостоявш|эффективност.*поставщик|конверси.*товар', q) and can(db, user, 'analytics.read') and can(db, user, 'analytics.reports'):
        from app.analytics.nomenclature import Filters, nomenclature_report

        start, end = period(q)
        by = 'supplier' if 'поставщик' in q else 'product'
        report = nomenclature_report(db, user, start, end, Filters(by=by), compare=False)
        context.tables['аналитика_номенклатуры'] = [report['summary']]
        context.tables['группы_аналитики'] = report['groups'][:12]
        context.tables['подтвержденные_причины_отказов'] = report['reasons'][:12]
        context.tables['рекомендации_аналитики'] = report['recommendations'][:8]
        context.record['период_аналитики'] = {'с': start, 'по': end}
        context.sources.append(AssistantChatSource(label='Аналитика номенклатуры', href='/analytics/nomenclature'))
    if re.search('аналитик|конверси|статистик|выручк|дебитор|активност', q) and can(db, user, 'analytics.read'):
        start, end = period(q)
        data = report_data(db, user, start, end, None, False)
        context.tables['аналитика'] = [{k: data[k] for k in (
            'period', 'new_requests', 'sales', 'closed_requests', 'conversion', 'active_requests', 'overdue_tasks')}]
        context.tables['активность_менеджеров'] = data['manager_activity'][:15]
        context.tables['дебиторская_задолженность'] = data['receivables']
        if len(data['manager_activity']) > 15:
            context.record['контекст_ограничен'] = True
        context.sources.append(AssistantChatSource(label='Аналитика', href='/analytics'))
