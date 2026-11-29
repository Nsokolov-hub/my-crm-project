from uuid import uuid4

import pytest
from sqlalchemy import func, select

from app.communication.call_routes import LIVE, router
from app.communication.models import Chat, ChatCall, ChatMember
from app.core.config import settings
from app.core.models import PermissionGrant, User
from app.core.security import current_user
from tests.support.postgres import concurrent_posts


@pytest.mark.postgres
def test_one_concurrent_call_and_one_answering_device(postgres_commerce, monkeypatch):
    env = postgres_commerce
    owner = env['owner_id']
    env['app'].include_router(router, prefix='/api/v1')
    monkeypatch.setattr(settings, 'crm_turn_urls', 'turn:relay.example.com:3478?transport=udp')
    monkeypatch.setattr(settings, 'crm_turn_secret', 'never-a-real-turn-shared-secret-used-only-in-tests')

    chats = {}
    with env['sessions'].begin() as db:
        for name in ('One', 'Two'):
            peer = User(email=f'{name.lower()}@example.test', name=name, password_hash='fixture-only')
            db.add(peer)
            db.flush()
            db.add(PermissionGrant(user_id=peer.id, code='chats.use', scope='all'))
            chat = Chat(title=name, kind='direct', owner_id=owner, direct_key=':'.join(sorted((owner, peer.id))))
            db.add(chat)
            db.flush()
            db.add_all(ChatMember(chat_id=chat.id, user_id=user_id) for user_id in (owner, peer.id))
            chats[chat.id] = peer

    responses = concurrent_posts(env, [
        (f'/chats/{chat_id}/calls', {'device_id': str(uuid4())}) for chat_id in chats
    ])
    assert sorted(result.status_code for result in responses) == [201, 409], [res.text for res in responses]
    assert next(result for result in responses if result.status_code == 409).json()['code'] == 'CALL_BUSY'
    first = next(result for result in responses if result.status_code == 201).json()
    with env['sessions']() as db:
        assert db.scalar(select(func.count()).select_from(ChatCall).where(ChatCall.status.in_(LIVE))) == 1

    env['app'].dependency_overrides[current_user] = lambda: chats[first['chat_id']]
    devices = [str(uuid4()), str(uuid4())]
    responses = concurrent_posts(env, [
        (f'/chat-calls/{first["id"]}/accept', {'device_id': device}) for device in devices
    ])
    assert sorted(result.status_code for result in responses) == [200, 409], [res.text for res in responses]
    assert next(result for result in responses if result.status_code == 409).json()['code'] == 'CALL_OTHER_WINDOW'
    with env['sessions']() as db:
        row = db.get(ChatCall, first['id'])
        assert row.status == 'accepted'
        assert row.callee_device_id == devices[0 if responses[0].status_code == 200 else 1]
