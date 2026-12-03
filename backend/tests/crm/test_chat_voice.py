from uuid import uuid4

import pytest

from app.communication.files import validate_upload
from app.communication.models import ChatMember, FileRecord
from app.communication.voice import VOICE_MAX_SIZE
from app.core.errors import DomainError
from app.core.models import PermissionGrant
from tests.support.crm import login, post


def box(kind: bytes, data: bytes) -> bytes:
    return (len(data) + 8).to_bytes(4) + kind + data


def mp4(*handlers: bytes) -> bytes:
    tracks = b''.join(box(b'trak', box(b'mdia', box(b'hdlr', b'\0' * 8 + type_))) for type_ in handlers)
    return box(b'ftyp', b'M4A \0\0\0\0') + box(b'moov', tracks) + box(b'mdat', b'frame')


def element(kind: int, payload: bytes) -> bytes:
    return kind.to_bytes((kind.bit_length() + 7) // 8) + bytes([128 + len(payload)]) + payload


def webm(track_type: int = 2) -> bytes:
    track = element(0x83, bytes([track_type])) + element(0x86, b'A_OPUS')
    segment = element(0x1654AE6B, element(0xAE, track)) + element(0x1F43B675, b'frame')
    return element(0x1A45DFA3, element(0x4282, b'webm')) + element(0x18538067, segment)


def ogg_page(packet: bytes, number: int, flags: int, granule: int, serial: int) -> bytes:
    return (b'OggS\0' + bytes([flags]) + granule.to_bytes(8, 'little') + serial.to_bytes(4, 'little') +
            number.to_bytes(4, 'little') + b'\0' * 4 + bytes([1, len(packet)]) + packet)


def ogg(serial: int = 10) -> bytes:
    return (ogg_page(b'OpusHead' + b'\1\1' + b'\0' * 9, 0, 2, 0, 10) +
            ogg_page(b'OpusTags' + b'\0' * 8, 1, 0, 0, 10) + ogg_page(b'frame', 2, 4, 960, serial))


@pytest.mark.parametrize(('name', 'media', 'payload'), [
    ('Запись.m4a', 'audio/mp4', mp4(b'soun')),
    ('Запись.webm', 'audio/webm', webm()),
    ('Запись.ogg', 'audio/ogg', ogg()),
])
def test_recorder_audio_types(name, media, payload):
    assert validate_upload(name, media, payload, allow_voice=True) == (name, media)
    with pytest.raises(DomainError, match='только в обсуждениях'):
        validate_upload(name, media, payload)


@pytest.mark.parametrize(('name', 'media', 'payload'), [
    ('custom.m4a', 'audio/mp4', mp4(b'soun', b'vide')),
    ('broken.mp4', 'audio/mp4', mp4(b'soun')[:-3]),
    ('video.webm', 'audio/webm', webm(1)),
    ('mixed.ogg', 'audio/ogg', ogg(11)),
    ('picture.webm', 'audio/webm', b'\x89PNG\r\n\x1a\n'),
])
def test_voice_rejects_video_wrong_container_or_truncation(name, media, payload):
    with pytest.raises(DomainError, match='Содержимое не соответствует'):
        validate_upload(name, media, payload, allow_voice=True)


def test_voice_upload_quarantine_send_playback_and_membership(crm):
    manager = crm['manager']
    with crm['sessions'].begin() as db:
        db.add(PermissionGrant(user_id=manager.id, code='chats.use', scope='all'))
    login(crm)
    client = crm['client']
    chat = post(crm, '/chats', {'kind': 'group', 'title': 'Голосовые', 'member_ids': [manager.id]})
    chat_id = chat['id']
    data = {'entity_type': 'chat', 'entity_id': chat_id}
    upload = {**data, 'voice_duration_seconds': '17'}
    headers = {'Idempotency-Key': str(uuid4())}
    payload = mp4(b'soun')
    media = {'file': ('Голосовое.m4a', payload, 'audio/mp4;codecs=mp4a.40.2')}
    response = client.post('/api/v1/files', data=upload, files=media, headers=headers)
    assert response.status_code == 201, response.text
    uploaded = response.json()
    assert uploaded['media_type'] == 'audio/mp4' and uploaded['status'] == 'quarantined'
    assert uploaded['voice_duration_seconds'] == 17
    assert 'storage_key' not in uploaded
    assert client.post('/api/v1/files', data=upload, files=media, headers=headers).json() == uploaded
    oversized = client.post('/api/v1/files', data=data, files={
        'file': ('large.webm ', b'x' * (VOICE_MAX_SIZE + 1), 'audio/webm')
    }, headers={'Idempotency-Key': str(uuid4())})
    assert oversized.status_code == 413, oversized.text
    path = f'/api/v1/files/{uploaded["id"]}'
    message = {'file_ids': [uploaded['id']]}
    assert client.get(path).json()['status'] == 'quarantined'
    assert client.get(f'{path}/audio').status_code == 409
    assert post(crm, f'/chats/{chat_id}/messages', message, status=409)['code'] == 'FILE_NOT_READY'
    with crm['sessions'].begin() as db:
        db.get(FileRecord, uploaded['id']).status = 'clean'
    login(crm, 'manager@example.com')
    assert client.get(f'{path}/audio').status_code == 404
    assert client.get(path).status_code == 404
    assert client.get('/api/v1/files', params=data).json()['items'] == []
    login(crm)
    attached = post(crm, f'/chats/{chat_id}/messages', message)['files'][0]
    assert (attached['id'], attached['voice_duration_seconds']) == (uploaded['id'], 17)

    # A recipient can play a recording even without the right to export other documents.
    login(crm, 'manager@example.com')
    assert client.get(f'{path}/download').status_code == 403
    player = client.get(f'{path}/audio')
    assert player.status_code == 200 and player.content == payload
    assert player.headers['Content-Type'] == 'audio/mp4'
    assert player.headers['Content-Disposition'] == 'inline'
    assert 'no-store' in player.headers['Cache-Control']
    assert player.headers['X-Content-Type-Options'] == 'nosniff'
    part = client.get(f'{path}/audio', headers={'Range': 'bytes=0-1'})
    assert (part.status_code, part.content, part.headers['Content-Range']) == (
        206, payload[:2], f'bytes 0-1/{len(payload)}'
    )
    suffix = client.get(f'{path}/audio', headers={'Range': 'bytes=-5'})
    assert (suffix.status_code, suffix.content) == (206, payload[-5:])
    assert client.get(f'{path}/audio', headers={'Range': 'bytes=999-'}).status_code == 416

    with crm['sessions'].begin() as db:
        db.query(ChatMember).filter_by(chat_id=chat_id, user_id=manager.id).one().active = False
    assert client.get(f'{path}/audio').status_code == 404
