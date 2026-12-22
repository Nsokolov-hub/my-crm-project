import json

import httpx
import pytest
from pydantic import SecretStr

from app.assistant import chat, routes
from app.assistant.models import QuoteAnalysis, QuoteAnalysisFile
from app.communication.models import FileRecord
from app.core.config import settings
from app.core.db import utcnow
from app.core.errors import DomainError
from app.crm.models import Counterparty, Request, RequestItem
from tests.support.crm import login

PATH = '/api/v1/ai/chat'
QUESTION = [{'role': 'user', 'content': 'Что известно по этой карточке?'}]


@pytest.fixture
def cards(crm):
    owner, manager = crm['admin'], crm['manager']
    with crm['sessions'].begin() as db:
        db.merge(manager).ai_enabled = True
        client = Counterparty(kind='client', name='Покупатель', owner_id=manager.id)
        db.add(client)
        db.flush()
        own = Request(title='Своя заявка', number='AI-CHAT-1', client_id=client.id, owner_id=manager.id)
        other = Request(title='Чужая закрытая для менеджера', number='AI-CHAT-2',
                        client_id=client.id, owner_id=owner.id)
        previous = Request(title='Архивный заказ', number='AI-CHAT-3', client_id=client.id, owner_id=manager.id)
        db.add_all((own, other, previous))
        db.flush()
        db.add(RequestItem(request_id=own.id, description='Короб архивный', quantity=8,
                           unit='pcs', purchase_price=9876543))
        db.add(RequestItem(request_id=previous.id, description='Короб архивный', quantity=2, unit='pcs'))
        job = QuoteAnalysis(request_id=own.id, author_id=owner.id)
        db.add(job)
        db.flush()
        files = []
        for index, (name, status, supplier) in enumerate((
            ('Хороший.pdf', 'clean', 'Первый поставщик'),
            ('Другой.pdf', 'clean', 'Второй поставщик'),
            ('Заблокирован.pdf', 'infected', 'Третий поставщик'),
        )):
            file = FileRecord(name=name, media_type='application/pdf', size=50, sha256=f'{index:064x}',
                              storage_key=f'test-only/{index}', author_id=owner.id, classification='purchase',
                              request_id=own.id, status=status)
            db.add(file)
            db.flush()
            db.add(QuoteAnalysisFile(
                analysis_id=job.id, file_id=file.id, status='completed', available_at=utcnow(),
                result={'supplier': supplier, 'payment_terms': 'Предоплата 50%', 'items': [
                    {'name': 'Контрольный образец', 'delivery_days': None, 'lead_time': '3–5 weeks'},
                ]},
            ))
            files.append(file.id)
        return client.id, own.id, other.id, job.id, files


@pytest.fixture
def model_calls(monkeypatch):
    monkeypatch.setattr(settings, 'crm_ai_base_url', 'http://127.0.0.1:8080/v1')
    monkeypatch.setattr(settings, 'crm_ai_api_key', SecretStr('test-only'))
    calls = []

    def fake(facts, messages):
        calls.append(json.dumps([facts.record, facts.tables], default=str, ensure_ascii=False))
        return 'Ответ по доступным данным'

    monkeypatch.setattr(routes, 'ask_model', fake)
    return calls


def test_chat_enforces_login_csrf_and_current_card_permissions(crm, cards, model_calls):
    client_id, own_id, other_id, job_id, _ = cards
    api = crm['client']
    own = {'scope': 'request', 'context_id': own_id, 'messages': QUESTION}
    assert api.post(PATH, json=own).status_code == 401
    login(crm, 'manager@example.com')
    assert api.post(PATH, json=own, headers={'X-CSRF-Token': 'invalid'}).status_code == 403
    assert api.post(PATH, json={**own, 'context_id': other_id}).status_code == 404
    quote = {'scope': 'quote', 'context_id': job_id, 'request_id': own_id, 'messages': QUESTION}
    assert api.post(PATH, json=quote).status_code == 403
    assert model_calls == []

    response = api.post(PATH, json=own)
    assert response.status_code == 200, response.text
    assert response.json()['answer'] == 'Ответ по доступным данным'
    assert response.json()['sources'][0]['href'] == f'/requests/{own_id}'
    assert 'Короб архивный' in model_calls[-1]
    assert '9876543' not in model_calls[-1]

    response = api.post(PATH, json={'scope': 'client', 'context_id': client_id, 'messages': QUESTION})
    assert response.status_code == 200, response.text
    assert 'Своя заявка' in model_calls[-1]
    assert 'Чужая закрытая' not in model_calls[-1]
    assert all(other_id not in source['href'] for source in response.json()['sources'])
    frequent = {
        'scope': 'client', 'context_id': client_id,
        'messages': [{'role': 'user', 'content': 'Какой товар клиент запрашивает чаще всего?'}],
    }
    assert api.post(PATH, json=frequent).status_code == 200
    assert 'Короб архивный' in model_calls[-1]
    assert 'Архивный заказ' not in model_calls[-1]


def test_desk_chat_lists_only_visible_open_requests(crm, cards, model_calls):
    session = login(crm, 'manager@example.com')
    api = crm['client']
    own_user = session['user']['id']
    foreign = {'scope': 'desk', 'context_id': 'someone-else', 'messages': QUESTION}
    assert api.post(PATH, json=foreign).status_code == 404
    response = api.post(PATH, json={'scope': 'desk', 'context_id': own_user, 'messages': QUESTION})
    assert response.status_code == 200, response.text
    assert 'Своя заявка' in model_calls[-1]
    assert 'Чужая закрытая' not in model_calls[-1]


def test_simple_facts_return_current_values_without_inference(crm, cards, model_calls):
    _, own_id, other_id, _, _ = cards
    session = login(crm, 'manager@example.com')
    api = crm['client']

    def ask(scope, context, question):
        return api.post(PATH, json={'scope': scope, 'context_id': context,
                                    'messages': [{'role': 'user', 'content': question}]})

    answer = ask('request', own_id, 'Назови точный номер и текущий этап этой заявки. Дай короткий ответ.')
    assert answer.status_code == 200 and 'AI-CHAT-1' in answer.json()['answer']
    assert 'новая' in answer.json()['answer']
    assert answer.json()['sources'][0]['href'] == f'/requests/{own_id}'
    assert ask('request', own_id, 'Кто клиент этой заявки?').json()['answer'] == 'Клиент по заявке AI-CHAT-1 — Покупатель.'
    assert 'не установлен' in ask('request', own_id, 'Какой срок заявки?').json()['answer']
    assert ask('request', other_id, 'Какой этап этой заявки?').status_code == 404

    desk = session['user']['id']
    answer = ask('desk', desk, 'Какой этап у заявки AI-CHAT-1?')
    assert answer.status_code == 200 and 'AI-CHAT-1' in answer.json()['answer']
    answer = ask('desk', desk, 'Сколько открытых заявок доступно и сколько просрочено?')
    assert answer.status_code == 200 and answer.json()['answer'] == 'Доступных открытых заявок — 2, из них просрочено — 0.'
    answer = ask('desk', desk, 'Какие заявки сейчас в работе?')
    assert answer.status_code == 200 and 'AI-CHAT-1' in answer.json()['answer']
    assert 'AI-CHAT-2' not in answer.json()['answer']
    answer = ask('desk', desk, 'Какие задачи требуют внимания сегодня?')
    assert answer.status_code == 200 and 'Открытых задач со сроком сегодня или раньше нет' in answer.json()['answer']
    assert ask('desk', 'someone-else', 'Сколько заявок в работе?').status_code == 404
    assert not model_calls

    hidden = ask('desk', desk, 'Какой этап у заявки AI-CHAT-2?')
    assert hidden.status_code == 200 and 'Чужая закрытая' not in model_calls[-1]
    assert all(other_id not in source['href'] for source in hidden.json()['sources'])
    assert ask('request', own_id, 'Как изменить этап заявки?').json()['answer'] == 'Ответ по доступным данным'


def test_desk_can_find_older_request_by_number_without_exposing_other_requests(crm, cards, model_calls):
    client_id, own_id, other_id, _, _ = cards
    manager = crm['manager']
    with crm['sessions'].begin() as db:
        db.add_all(Request(title=f'Новая заявка {index}', number=f'NEW-{index}', client_id=client_id,
                           owner_id=manager.id) for index in range(20))
    session = login(crm, 'manager@example.com')
    api = crm['client']

    def ask(question):
        return api.post(PATH, json={'scope': 'desk', 'context_id': session['user']['id'],
                                    'messages': [{'role': 'user', 'content': question}]})

    answer = ask('Какие позиции в AI-CHAT-1?')
    assert answer.status_code == 200, answer.text
    assert 'Короб архивный' in model_calls[-1]
    assert '9876543' not in model_calls[-1]
    assert any(source['href'] == f'/requests/{own_id}' for source in answer.json()['sources'])
    answer = ask('Покажи AI-CHAT-2')
    assert answer.status_code == 200, answer.text
    assert 'Чужая закрытая' not in model_calls[-1]
    assert all(other_id not in source['href'] for source in answer.json()['sources'])


def test_desk_preserves_nested_context_limits(crm, cards, model_calls):
    client_id, own_id, _, _, _ = cards
    manager = crm['manager']
    with crm['sessions'].begin() as db:
        db.add_all(RequestItem(request_id=own_id, description=f'Дополнительная позиция {index}')
                   for index in range(30))
        db.add_all(Request(title=f'Заявка клиента {index}', number=f'CLIENT-{index}', client_id=client_id,
                           owner_id=manager.id) for index in range(7))
    session = login(crm, 'manager@example.com')
    api = crm['client']

    def facts(question):
        answer = api.post(PATH, json={'scope': 'desk', 'context_id': session['user']['id'],
                                     'messages': [{'role': 'user', 'content': question}]})
        assert answer.status_code == 200, answer.text
        return json.loads(model_calls[-1])

    record, tables = facts('Какие позиции в AI-CHAT-1?')
    assert record['номер'] == 'AI-CHAT-1'
    assert 'найденные_заявки' not in tables
    assert len(tables['позиции']) == 30
    assert record['контекст_ограничен'] is True

    record, tables = facts('Сравни позиции в AI-CHAT-1 с историей')
    assert len(tables['найденные_заявки']) == 1
    assert len(tables['позиции']) == 30
    assert record['контекст_ограничен'] is True

    record, tables = facts('Расскажи о клиенте Покупатель')
    assert len(tables['найденные_заявки']) == 9
    assert len(tables['недавние_заявки']) == 8
    assert record['контекст_ограничен'] is True


def test_chat_quote_uses_only_clean_files_from_selected_analysis(crm, cards, model_calls):
    _, own_id, other_id, job_id, (clean, _, infected) = cards
    login(crm)
    api = crm['client']
    quote = {'scope': 'quote', 'context_id': job_id, 'request_id': own_id, 'messages': QUESTION}
    assert api.post(PATH, json={**quote, 'request_id': other_id}).status_code == 404
    assert api.post(PATH, json={**quote, 'file_id': infected}).status_code == 409
    assert model_calls == []
    answer = api.post(PATH, json={**quote, 'file_id': clean})
    assert answer.status_code == 200, answer.text
    assert 'Первый поставщик' in model_calls[-1]
    assert 'Второй поставщик' not in model_calls[-1] and 'Третий поставщик' not in model_calls[-1]
    assert '3–5 weeks' in model_calls[-1] and 'срок_из_КП' in model_calls[-1]
    assert any(source['href'] == f'/api/v1/files/{clean}/download' for source in answer.json()['sources'])


def test_chat_exposes_only_complete_final_answers(monkeypatch):
    monkeypatch.setattr(settings, 'crm_ai_base_url', 'http://127.0.0.1:8080/v1')
    monkeypatch.setattr(settings, 'crm_ai_api_key', SecretStr('test-only'))
    content = '{"answer":"Запросили 8 коробов."}'
    finish = 'stop'

    def upstream(request):
        body = json.loads(request.content)
        assert body['response_format']['json_schema']['name'] == 'crm_chat_answer'
        return httpx.Response(200, json={'choices': [{'finish_reason': finish, 'message': {'content': content}}]})

    original = httpx.Client
    monkeypatch.setattr(chat.httpx, 'Client', lambda **opts: original(**opts, transport=httpx.MockTransport(upstream)))
    context = chat.ChatContext({'количество': 8}, {}, [])
    messages = [chat.AssistantChatMessage.model_validate(QUESTION[0])]
    assert chat.ask_model(context, messages) == 'Запросили 8 коробов.'

    for finish, content in (
        ('stop', '{"answer":"◁think▷ Внутренний черновик"}'),
        ('stop', '◁think▷ Внутренний черновик'),
        ('length', '{"answer":"Оборванный текст"}'),
    ):
        with pytest.raises(DomainError, match='ИИ-ассистент не вернул текст ответа'):
            chat.ask_model(context, messages)


def test_sales_and_private_history(crm, cards, model_calls):
    from app.assistant.models import AssistantTurn

    client = crm['client']
    login(crm)
    ref = {'scope': 'desk', 'context_id': crm['admin'].id}
    question = 'Дай статистику по продажам среди менеджеров за ноябрь 2026'
    answer = client.post(PATH, json={**ref, 'messages': [{'role': 'user', 'content': question}]}).json()
    assert '01.11.2026' in answer['answer'] and not model_calls
    with crm['sessions']() as db:
        assert question not in db.query(AssistantTurn).one().encrypted
    history = '/api/v1/ai/history'
    assert client.post(history, json=ref).json()['items'][0]['messages'][1]['content'] == answer['answer']
    login(crm, 'manager@example.com')
    assert client.post(history, json=ref).status_code == 404
    manager = {'scope': 'desk', 'context_id': crm['manager'].id}
    assert not client.post(history, json=manager).json()['items']
    denied = client.post(PATH, json={**manager, 'messages': [{'role': 'user', 'content': question}]}).json()
    assert 'требуется право' in denied['answer']
    login(crm)
    assert client.post(history+'/delete', json={**ref, 'thread_id': answer['thread_id']}).status_code == 200
    assert not client.post(history, json=ref).json()['items']


def test_web_search_isolated_from_crm_and_history(crm, cards, model_calls, monkeypatch):
    from app.assistant import web_search

    seen = []
    def sample(q):
        seen.append(q)
        return [('https://example.org/info', (1, 'Факт', 'Фрагмент', 'example.org'))]

    monkeypatch.setattr(web_search, 'results', sample)
    login(crm)
    reply = crm['client'].post(PATH, json={'scope': 'desk', 'context_id': crm['admin'].id, 'web_search': True,
        'messages': [{'role': 'user', 'content': 'Частные данные'}, {'role': 'assistant', 'content': 'Секрет'},
                     {'role': 'user', 'content': 'Найди реестр в интернете'}]})
    assert seen == ['реестр']
    assert reply.json()['sources'][0]['external']
    assert 'Частные данные' not in str(model_calls) and 'Покупатель' not in str(model_calls)


def test_sections_read_their_registries(crm, cards, model_calls):
    login(crm)
    q = ('Статистика конверсии, контакты, уведомления, звонки, настройки, сертификаты, запреты, '
         'чаты, отсутствия, согласования, документы, заказы поставщикам, волны, оплаты, платёжный календарь')
    response = crm['client'].post(PATH, json={'scope': 'desk', 'context_id': crm['admin'].id,
                                            'messages': [{'role': 'user', 'content': q}]})
    assert response.status_code == 200
    links = {r['href'] for r in response.json()['sources']}
    assert {'/analytics', '/restrictions', '/documents', '/contacts', '/payments', '/waves', '/chats'} <= links


def test_sales_answer_matches_confirmed_positions(crm):
    from tests.support.business import cmd, release, structured

    req, data, _, _ = structured(crm)
    saved = cmd(crm, f"/requests/{req['id']}/calculations", data)
    release(crm, req, saved, '1')
    with crm['sessions'].begin() as db:
        row = db.get(Request, req['id'])
        row.is_test = False
        row.sale_confirmed_at = utcnow()
    answer = crm['client'].post(PATH, json={'scope': 'desk', 'context_id': crm['admin'].id,
        'messages': [{'role': 'user', 'content': 'Дай статистику продаж среди менеджеров за сегодня'}]}).json()
    assert '1,500.00 / 500.00 RUB' in answer['answer']
    assert crm['admin'].name in answer['answer']


def test_general_chatgpt_scope_saves_history_and_free_web_search_answers_without_crm_framing(crm, cards, monkeypatch):
    from app.assistant import web_search

    monkeypatch.setattr(settings, 'crm_ai_base_url', 'http://127.0.0.1:8080/v1')
    monkeypatch.setattr(settings, 'crm_ai_api_key', SecretStr('test-only'))
    seen_payloads = []

    def upstream(request):
        body = json.loads(request.content)
        seen_payloads.append(body)
        return httpx.Response(200, json={
            'choices': [{'finish_reason': 'stop', 'message': {'content': '<think>internal</think>Свободный ответ с [1].'}}]
        })

    original = httpx.Client
    monkeypatch.setattr(chat.httpx, 'Client', lambda **opts: original(**opts, transport=httpx.MockTransport(upstream)))
    monkeypatch.setattr(
        web_search,
        'results',
        lambda _q: [('https://cbr.ru/currency_base/daily/', (5, 'Курсы ЦБ РФ', 'USD = 90 RUB', 'cbr.ru'))],
    )
    monkeypatch.setattr(web_search, 'fetch_public_page', lambda _url: ('Курсы ЦБ РФ', 'USD 90.00 RUB'))

    login(crm)
    api = crm['client']
    user_id = crm['admin'].id

    # Turn 1: general scope without web search -> free ChatGPT prompt, no json_schema, no CRM JSON wrapper.
    first = api.post(PATH, json={
        'scope': 'general',
        'context_id': user_id,
        'messages': [{'role': 'user', 'content': 'Напиши письмо поставщику'}],
    })
    assert first.status_code == 200, first.text
    first_data = first.json()
    assert first_data['answer'] == 'Свободный ответ с [1].'
    assert first_data['thread_id']
    assert 'response_format' not in seen_payloads[-1]
    assert 'Данные CRM (JSON)' not in seen_payloads[-1]['messages'][-1]['content']

    # Turn 2: follow-up in general scope WITH web_search -> preserves full multi-turn history + fetches web results.
    second = api.post(PATH, json={
        'scope': 'general',
        'context_id': user_id,
        'thread_id': first_data['thread_id'],
        'web_search': True,
        'messages': [
            {'role': 'user', 'content': 'Напиши письмо поставщику'},
            {'role': 'assistant', 'content': first_data['answer']},
            {'role': 'user', 'content': 'А какой сегодня курс доллара ЦБ?'},
        ],
    })
    assert second.status_code == 200, second.text
    second_data = second.json()
    assert second_data['sources'][0]['href'] == 'https://cbr.ru/currency_base/daily/'
    assert len(seen_payloads[-1]['messages']) == 4
    assert 'Результаты поиска в интернете:' in seen_payloads[-1]['messages'][-1]['content']
    assert 'USD 90.00 RUB' in seen_payloads[-1]['messages'][-1]['content']

    # History returns the saved multi-turn thread under scope='general'.
    saved = api.post('/api/v1/ai/history', json={'scope': 'general', 'context_id': user_id}).json()
    assert len(saved['items']) == 1
    assert len(saved['items'][0]['messages']) == 4


def test_adaptive_reasoning_cache_prompt_and_page_path_context(crm, cards, monkeypatch):
    from app.crm.models import RestrictedSubstance

    monkeypatch.setattr(settings, 'crm_ai_base_url', 'http://127.0.0.1:8080/v1')
    monkeypatch.setattr(settings, 'crm_ai_api_key', SecretStr('test-only'))
    monkeypatch.setattr(settings, 'crm_ai_model', 'gemma4-26b-a4b')
    seen_payloads = []

    def upstream(request):
        body = json.loads(request.content)
        seen_payloads.append(body)
        return httpx.Response(200, json={
            'choices': [{'finish_reason': 'stop', 'message': {'content': '{"answer":"Готово"}'}}]
        })

    original = httpx.Client
    monkeypatch.setattr(chat.httpx, 'Client', lambda **opts: original(**opts, transport=httpx.MockTransport(upstream)))

    _, own_id, _, _, _ = cards
    with crm['sessions'].begin() as db:
        db.add(RestrictedSubstance(name='Ацетонитрил тестовый', cas='75-05-8', comment='Ограничен'))
        db.add(RequestItem(request_id=own_id, description='Ацетонитрил', cas='75-05-8', quantity=1, unit='pcs'))

    login(crm)
    api = crm['client']
    uid = crm['admin'].id

    # Simple lookup on /waves -> reasoning_effort='none', cache_prompt=True, and /waves registry auto-loaded via page_path.
    simple = api.post(PATH, json={
        'scope': 'desk', 'context_id': uid, 'page_path': '/waves',
        'messages': [{'role': 'user', 'content': 'Что актуально сейчас?'}],
    })
    assert simple.status_code == 200, simple.text
    assert seen_payloads[-1]['cache_prompt'] is True
    assert seen_payloads[-1]['reasoning_effort'] == 'none'
    assert any(src['href'] == '/waves' for src in simple.json()['sources'])

    # Complex comparative/calculation question -> reasoning_effort='low' with extra token headroom.
    complex_reply = api.post(PATH, json={
        'scope': 'request', 'context_id': own_id,
        'messages': [{'role': 'user', 'content': 'Сравни предложения и рассчитай маржу в процентах'}],
    })
    assert complex_reply.status_code == 200, complex_reply.text
    assert seen_payloads[-1]['reasoning_effort'] == 'low'
    assert seen_payloads[-1]['max_tokens'] > chat.MAX_REPLY_TOKENS
    assert 'запрещённые_вещества_в_заявке' in seen_payloads[-1]['messages'][-1]['content']
    assert '75-05-8' in seen_payloads[-1]['messages'][-1]['content']


def test_gemma_thought_markers_are_cleaned_in_free_mode():
    cleaned = chat._clean_free_answer('<|channel>thought\nsecret<channel|>Итоговый ответ')
    assert cleaned == 'Итоговый ответ'


def test_general_workspace_routes_crm_analytics_questions_to_real_crm_sales_data(crm, monkeypatch):
    from tests.support.business import cmd, release, structured

    req, data, _, _ = structured(crm)
    saved = cmd(crm, f"/requests/{req['id']}/calculations", data)
    release(crm, req, saved, '1')
    with crm['sessions'].begin() as db:
        row = db.get(Request, req['id'])
        row.is_test = False
        row.sale_confirmed_at = utcnow()

    monkeypatch.setattr(settings, 'crm_ai_base_url', 'http://127.0.0.1:8080/v1')
    monkeypatch.setattr(settings, 'crm_ai_api_key', SecretStr('test-only'))
    seen = []

    def upstream(request):
        body = json.loads(request.content)
        seen.append(body)
        return httpx.Response(200, json={
            'choices': [{'finish_reason': 'stop', 'message': {'content': '{"answer":"Лидер по выручке определён."}'}}]
        })

    original = httpx.Client
    monkeypatch.setattr(chat.httpx, 'Client', lambda **opts: original(**opts, transport=httpx.MockTransport(upstream)))

    # Even in scope='general' with sticky web_search=True, an internal CRM analytics question receives real CRM data!
    response = crm['client'].post(PATH, json={
        'scope': 'general',
        'context_id': crm['admin'].id,
        'web_search': True,
        'messages': [{'role': 'user', 'content': 'в crm системе посмотри раздел аналитика и посмотри кто больше всех заработал'}],
    })
    assert response.status_code == 200, response.text
    payload_text = seen[-1]['messages'][-1]['content']
    assert 'выручка_и_прибыль_по_менеджерам' in payload_text
    assert '1500' in payload_text
    assert crm['admin'].name in payload_text
    assert any(src['href'] == '/analytics/sales-managers' for src in response.json()['sources'])



