from uuid import uuid4

from app.communication.models import FileRecord
from app.core.config import settings
from app.core.models import PermissionGrant, User
from tests.crm.test_chat_voice import mp4
from tests.support.crm import login, post


def test_incoming_message_moves_an_older_chat_to_the_first_page(crm):
    manager = crm['manager']
    with crm['sessions'].begin() as db:
        db.add(PermissionGrant(user_id=manager.id, code='chats.use', scope='all'))

    client = crm['client']
    login(crm)
    older = post(crm, '/chats', {'kind': 'group', 'title': 'Старый чат', 'member_ids': [manager.id]})
    path = f'/chats/{older["id"]}/messages'
    post(crm, path, {'content': 'Раннее сообщение'})
    newer = post(crm, '/chats', {'kind': 'group', 'title': 'Новый чат', 'member_ids': [manager.id]})

    def first_chat():
        response = client.get('/api/v1/chats', params={'page_size': 1})
        assert response.status_code == 200, response.text
        assert response.json()['total'] == 2
        return response.json()['items'][0]

    assert first_chat()['id'] == newer['id']

    login(crm, manager.email)
    latest = post(crm, path, {'content': 'Входящее сообщение'})
    login(crm)
    first = first_chat()
    assert first['id'] == older['id'] and first['unread'] == 1

    post(crm, f'/chats/{older["id"]}/read', {'through': latest['sequence']}, status=200)
    first = first_chat()
    assert first['id'] == older['id'] and first['unread'] == 0

    login(crm, manager.email)
    assert client.delete(f'/api/v1{path}/{latest["id"]}').status_code == 200
    login(crm)
    assert first_chat()['id'] == newer['id']


def test_other_chat_history_and_its_files_are_available_only_to_allowlisted_accounts(crm, monkeypatch):
    manager = crm['manager']
    with crm['sessions'].begin() as db:
        colleague = User(email='colleague@example.com', name='Коллега', password_hash=manager.password_hash)
        auditor = User(email='reviewer@example.com', name='Сотрудник проверки', password_hash=manager.password_hash)
        db.add_all((colleague, auditor))
        db.flush()
        db.add_all((PermissionGrant(user_id=manager.id, code='chats.use', scope='all'),
                    PermissionGrant(user_id=manager.id, code='files.upload', scope='all'),
                    PermissionGrant(user_id=colleague.id, code='chats.use', scope='all'),
                    PermissionGrant(user_id=auditor.id, code='chats.use', scope='all')))
        colleague_id = colleague.id
        auditor_id = auditor.id
    monkeypatch.setattr(settings, 'crm_chat_auditor_ids', f' {auditor_id} , {uuid4()}')

    login(crm, manager.email)
    client = crm['client']
    chat_id = post(crm, '/chats', {'kind': 'direct', 'title': 'Личное обсуждение',
                                  'member_ids': [colleague_id]})['id']
    path = f'/api/v1/chats/{chat_id}/messages'
    audio = mp4(b'soun')
    uploaded = client.post('/api/v1/files', data={'entity_type': 'chat', 'entity_id': chat_id},
                           files={'file': ('voice.m4a', audio, 'audio/mp4')},
                           headers={'Idempotency-Key': str(uuid4())})
    assert uploaded.status_code == 201, uploaded.text
    file_id = uploaded.json()['id']
    with crm['sessions'].begin() as db:
        db.get(FileRecord, file_id).status = 'clean'
    key = str(uuid4())
    body = {'content': 'Сохранить у администратора', 'file_ids': [file_id]}
    first = post(crm, f'/chats/{chat_id}/messages', body, key=key)
    second = post(crm, f'/chats/{chat_id}/messages', {'content': 'После первого'})
    third = post(crm, f'/chats/{chat_id}/messages', {'content': 'Ещё не просмотрено'})
    assert client.get(path).json()['read_receipts'][colleague_id] == 0

    login(crm, 'colleague@example.com')
    assert client.get('/api/v1/chats', params={'scope': 'other'}).status_code == 403
    assert client.get(path, params={'scope': 'other'}).status_code == 403
    assert client.get('/api/v1/chats/unread-count').json()['unread'] == 3
    assert client.delete(f'{path}/{first["id"]}').status_code == 403
    assert post(crm, f'/chats/{chat_id}/read', {'through': first['sequence']}, status=200)['unread'] == 2
    audio_path = f'/api/v1/files/{file_id}/audio'
    assert client.get(audio_path).content == audio

    login(crm, manager.email)
    assert client.get(path, params={'after': third['sequence']}).json()['read_receipts'][colleague_id] == 1
    delete_url = f'{path}/{first["id"]}'
    deleted = client.delete(delete_url)
    assert deleted.status_code == 200, deleted.text
    assert client.delete(delete_url).json() == deleted.json()
    assert client.delete(f'{path}/{third["id"]}').status_code == 200
    assert client.post(path, json=body, headers={'Idempotency-Key': key}).status_code == 404

    login(crm, 'colleague@example.com')
    page = client.get(path, params={'deleted_after': 0, 'limit': 1}).json()
    assert page['items'] == [] and page['has_more'] and page['next_cursor'] == first['sequence']
    page = client.get(path, params={'after': first['id'], 'deleted_after': 0}).json()
    assert [row['id'] for row in page['items']] == [second['id']]
    assert page['next_cursor'] == third['sequence']
    assert page['last_deletion'] == 2
    assert {row['id']: row['deleted_at'] for row in page['deleted_messages']} == {first['id']: None, third['id']: None}
    assert client.get('/api/v1/chats/unread-count').json()['unread'] == 1
    assert client.get(audio_path).status_code == 404
    assert client.get(audio_path, params={'audit_chat_id': chat_id}).status_code == 403

    session = login(crm)
    assert session['can_audit_chats'] is False
    assert 'admin.users' in session['permissions']
    assert client.get(path).status_code == 404
    chat_path = f'/api/v1/chats/{chat_id}'
    for route in ('/api/v1/chats', chat_path, path):
        assert client.get(route, params={'scope': 'other'}).status_code == 403
    download_path = f'/api/v1/files/{file_id}/download'
    for route in (audio_path, download_path):
        assert client.get(route, params={'audit_chat_id': chat_id}).status_code == 404

    session = login(crm, 'reviewer@example.com')
    assert session['can_audit_chats'] is True
    assert 'admin.users' not in session['permissions']
    assert client.get('/api/v1/auth/me').json()['can_audit_chats'] is True
    assert client.get(chat_path, params={'scope': 'other'}).json()['id'] == chat_id
    other_chats = client.get('/api/v1/chats', params={'scope': 'other'}).json()['items']
    assert [row['id'] for row in other_chats] == [chat_id]
    history = client.get(path, params={'scope': 'other', 'deleted_after': 0}).json()
    saved = history['items'][0]
    assert saved['content'] == body['content']
    assert saved['deleted_at'] and saved['files'][0]['id'] == file_id
    assert auditor_id not in history['read_receipts']
    assert client.get(audio_path, params={'audit_chat_id': chat_id}).content == audio
    assert client.get(download_path, params={'audit_chat_id': chat_id}).content == audio
    assert client.post(f'/api/v1/chats/{chat_id}/read', json={}).status_code == 404
    assert client.post(path, json={'content': 'Отправка из режима просмотра'}).status_code == 404

    monkeypatch.setattr(settings, 'crm_chat_auditor_ids', '')
    assert client.get('/api/v1/auth/me').json()['can_audit_chats'] is False
    assert client.get(path, params={'scope': 'other'}).status_code == 403


def test_non_allowlisted_admin_can_still_access_deleted_messages_and_files_in_own_chat(crm, monkeypatch):
    monkeypatch.setattr(settings, 'crm_chat_auditor_ids', '')
    manager = crm['manager']
    with crm['sessions'].begin() as db:
        db.add(PermissionGrant(user_id=manager.id, code='chats.use', scope='all'))

    login(crm)
    client = crm['client']
    chat = post(crm, '/chats', {'kind': 'group', 'title': 'Рабочий чат', 'member_ids': [manager.id]})
    chat_id = chat['id']
    audio = mp4(b'soun')
    upload = client.post('/api/v1/files', data={'entity_type': 'chat', 'entity_id': chat_id},
                         files={'file': ('voice.m4a', audio, 'audio/mp4')},
                         headers={'Idempotency-Key': str(uuid4())})
    assert upload.status_code == 201, upload.text
    file_id = upload.json()['id']
    with crm['sessions'].begin() as db:
        db.get(FileRecord, file_id).status = 'clean'
    message = post(crm, f'/chats/{chat_id}/messages', {'file_ids': [file_id]})
    path = f'/api/v1/chats/{chat_id}/messages'
    assert client.delete(f'{path}/{message["id"]}').status_code == 200
    assert client.get(path).json()['items'][0]['files'][0]['id'] == file_id
    assert client.get(path, params={'scope': 'other'}).status_code == 403
    audio_path = f'/api/v1/files/{file_id}/audio'
    assert client.get(audio_path, params={'audit_chat_id': chat_id}).content == audio

    login(crm, manager.email)
    assert client.get(path).json()['items'] == []
    assert client.get(audio_path, params={'audit_chat_id': chat_id}).status_code == 403
