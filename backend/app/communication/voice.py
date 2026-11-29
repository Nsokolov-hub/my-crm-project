"""Validate the audio-only containers produced by browser recorders."""

from collections.abc import Iterator

VOICE_TYPES = {'.webm': 'audio/webm', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.ogg': 'audio/ogg'}
VOICE_MEDIA_TYPES = frozenset(VOICE_TYPES.values())
VOICE_MAX_SIZE = 8 * 1024 * 1024


def _mp4_boxes(data: memoryview) -> Iterator[tuple[bytes, memoryview]]:
    offset = 0
    while offset < len(data):
        header = 8
        if len(data) - offset < header:
            raise ValueError('Incomplete MP4 header')
        size = int.from_bytes(data[offset:offset + 4])
        kind = bytes(data[offset + 4:offset + 8])
        if size == 1:
            header = 16
            size = int.from_bytes(data[offset + 8:offset + 16])
        elif size == 0:
            size = len(data) - offset
        if not header <= size <= len(data) - offset:
            raise ValueError('Invalid MP4 box length')
        yield kind, data[offset + header:offset + size]
        offset += size


def _mp4_audio(data: memoryview) -> bool:
    boxes = _mp4_boxes(data)
    first, brand = next(boxes)
    if first != b'ftyp' or len(brand) < 8:
        return False
    media = False
    tracks = []
    for kind, box in boxes:
        if kind == b'mdat' and box:
            media = True
        if kind == b'moov':
            for child, track in _mp4_boxes(box):
                if child != b'trak':
                    continue
                handlers = [
                    bytes(handler[8:12]) for track_child, media_box in _mp4_boxes(track)
                    if track_child == b'mdia'
                    for media_child, handler in _mp4_boxes(media_box) if media_child == b'hdlr'
                ]
                tracks.append(handlers)
    return media and tracks == [[b'soun']]


def _ebml_integer(data: memoryview, offset: int, *, identifier: bool = False) -> tuple[int, int]:
    if offset >= len(data) or not (first := data[offset]):
        raise ValueError('Invalid EBML integer')
    length = 9 - first.bit_length()
    if offset + length > len(data) or (identifier and length > 4):
        raise ValueError('Incomplete EBML integer')
    value = int.from_bytes(data[offset:offset + length])
    return (value if identifier else value ^ (1 << (7 * length))), length


def _ebml_elements(data: memoryview) -> Iterator[tuple[int, memoryview]]:
    offset = 0
    while offset < len(data):
        kind, width = _ebml_integer(data, offset, identifier=True)
        size, length = _ebml_integer(data, offset + width)
        offset += width + length
        if size == (1 << (7 * length)) - 1:
            # Live WebM permits an unknown segment/last cluster size.
            if kind not in (0x18538067, 0x1F43B675):
                raise ValueError('Unknown size for non-streaming element')
            size = len(data) - offset
        if size > len(data) - offset:
            raise ValueError('Invalid EBML element length')
        yield kind, data[offset:offset + size]
        offset += size


def _webm_audio(data: memoryview) -> bool:
    elements = _ebml_elements(data)
    first, header = next(elements)
    if first != 0x1A45DFA3 or [bytes(value) for kind, value in _ebml_elements(header) if kind == 0x4282] != [b'webm']:
        return False
    for kind, segment in elements:
        if kind != 0x18538067:
            continue
        tracks = []
        media = False
        for child_kind, child in _ebml_elements(segment):
            if child_kind == 0x1F43B675 and child:
                media = True
            if child_kind != 0x1654AE6B:
                continue
            for entry_kind, entry in _ebml_elements(child):
                if entry_kind != 0xAE:
                    continue
                types = []
                codecs = []
                for field, value in _ebml_elements(entry):
                    if field == 0x83:
                        types.append(int.from_bytes(value))
                    elif field == 0x86:
                        codecs.append(bytes(value))
                tracks.append(types == [2] and codecs in ([b'A_OPUS'], [b'A_VORBIS']))
        if media and tracks == [True]:
            return True
    return False


def _ogg_audio(data: memoryview) -> bool:
    offset = 0
    serial = data[14:18]
    media = False
    while offset < len(data):
        header = data[offset:offset + 27]
        if len(header) < 27 or header[:5] != b'OggS\0' or header[14:18] != serial:
            return False
        table = data[offset + 27:offset + 27 + header[26]]
        start = offset + 27 + len(table)
        end = start + sum(table)
        if len(table) != header[26] or end > len(data):
            return False
        if offset == 0:
            packet = bytes(data[start:end])
            if not header[5] & 2 or not packet.startswith((b'OpusHead', b'\1vorbis')):
                return False
        elif 0 < int.from_bytes(header[6:14], 'little', signed=True) and start < end:
            media = True
        offset = end
    return media


def valid_voice(content: bytes, media_type: str) -> bool:
    validate = {'audio/mp4': _mp4_audio, 'audio/webm': _webm_audio, 'audio/ogg': _ogg_audio}[media_type]
    try:
        return validate(memoryview(content))
    except (ValueError, StopIteration):
        return False
