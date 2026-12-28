from uuid import uuid4

from app.assistant import documents, routes
from app.assistant.models import AssistantDocument
from app.assistant.semantic import (
    INDEX_VERSION,
    SemanticRanker,
    build_index,
    decode_index,
    encode_index,
    features,
)
from app.core.config import settings
from app.core.models import PermissionGrant
from app.core.security import cipher
from tests.support.crm import login


def index(*fragments):
    return build_index('technical.txt', [{'текст': fragment} for fragment in fragments])


def test_semantic_bilingual_and_exact_identifier_ranking():
    document = index('Lead time: 14 days after confirmation.', 'Payment after shipment.',
                     'Store refrigerated at 2–8°C.')
    query = SemanticRanker('Как долго ждать реактив?', [document])
    scores = query.scores(document, strict=True)
    assert scores[0] > max(scores[1:]) and scores[0] > 0
    assert scores[1] == 0  # Russian «долго» must not trigger overdue debt.
    query = SemanticRanker('При какой температуре держать реагент?', [document])
    scores = query.scores(document, strict=True)
    assert scores[2] > max(scores[:2])
    document = index('CAS 64-17-5: keep below 25°C.', 'CAS 67-56-1: температура хранения 2–8°C.',
                     'Общие правила хранения при низкой температуре.')
    scores = SemanticRanker('Какая температура хранения 64-17-5?', [document]).scores(document, strict=True)
    assert scores[0] > 0 and scores[1:] == [0, 0]
    document = index('Article AB-123. Store at room temperature.', 'AB-1234: температура хранения 2°C.')
    scores = SemanticRanker('Хранение AB-123?', [document]).scores(document, strict=True)
    assert scores[0] > 0 and scores[1] == 0
    assert 'i:10mg' not in features('10mg per vial')
    assert decode_index(encode_index(document)) == document


def test_distributional_search_uses_context_of_visible_corpus():
    document = index('Альфа связан с электролитом.', 'Альфа и электролит в растворе.',
                     'Электролит стабилизирует раствор.', 'Счёт выставляется после оплаты.')
    scores = SemanticRanker('Альфа', [document]).scores(document, strict=True)
    assert scores[0] > scores[2] > scores[3] == 0
    isolated = index('Электролит стабилизирует раствор.', 'Счёт выставляется после оплаты.')
    # Association cannot be learned from other, inaccessible documents or prior searches.
    assert SemanticRanker('Альфа', [isolated]).scores(isolated, strict=True) == [0, 0]


def test_semantic_knowledge_backfill_scope_and_cleanup(crm, monkeypatch):
    login(crm)
    api = crm['client']
    monkeypatch.setattr(settings, 'crm_ai_manager_ids', crm['admin'].id)
    monkeypatch.setattr(documents, 'scan_content', lambda data: True)
    ref = {'scope': 'general', 'context_id': crm['admin'].id, 'thread_id': str(uuid4())}
    path = '/api/v1/ai/chat/documents'

    def upload(name: str, text: str):
        import json
        response = api.post(path + '/upload', data={'context': json.dumps(ref)},
                            files={'file': (name, text.encode(), 'text/plain')})
        assert response.status_code == 200, response.text
        return response.json()['id']

    public_id = upload('shipping.txt', 'Lead time is 14 business days.')
    private_id = upload('private.txt', 'Lead time secret internal is 77 days.')
    assert documents.run_one(crm['sessions']) and documents.run_one(crm['sessions'])
    assert api.post(f'{path}/{public_id}/publish', json={'category': 'regulation'}).status_code == 200
    with crm['sessions'].begin() as db:
        public = db.get(AssistantDocument, public_id)
        assert public.encrypted_search_index and public.search_index_version == INDEX_VERSION
        assert 'Lead time' not in public.encrypted_search_index
        assert decode_index(cipher().decrypt(public.encrypted_search_index.encode())).fragments
        # Simulate a ready document created before migration b5131053.
        public.encrypted_search_index = None
        public.search_index_version = None
        db.merge(crm['manager']).ai_enabled = True
        db.add(PermissionGrant(user_id=crm['manager'].id, code='catalog.read', scope='all'))
    facts = []
    monkeypatch.setattr(routes, 'ask_model', lambda context, messages: (facts.append(context) or 'Ответ'))
    login(crm, 'manager@example.com')
    response = api.post('/api/v1/ai/chat', json={
        'scope': 'desk', 'context_id': crm['manager'].id,
        'messages': [{'role': 'user', 'content': 'Как долго ждать поставку продукта?'}],
    })
    assert response.status_code == 200, response.text
    fragments = facts[0].tables['фрагменты_базы_знаний']
    assert any('14 business days' in fragment['текст'] for fragment in fragments)
    assert not any('77 days' in fragment['текст'] for fragment in fragments)
    assert documents.run_one(crm['sessions'])  # Worker persists the backfill without OCR.
    with crm['sessions'].begin() as db:
        assert db.get(AssistantDocument, public_id).search_index_version == INDEX_VERSION
    login(crm)
    assert api.delete(f'{path}/{private_id}').status_code == 200
    with crm['sessions'].begin() as db:
        removed = db.get(AssistantDocument, private_id)
        assert removed.encrypted_fragments is None and removed.encrypted_search_index is None
