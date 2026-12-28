#!/usr/bin/env python3
"""Keep recent completed CRM backup archives and optionally remove older ones.

Only the timestamped archive format used by recovery.py is eligible. The archive role is checked,
kept plaintext backups are verified against their internal manifest, and encrypted backups retain
an age header check (their contents require the separately held private key).
"""

import argparse
import hashlib
import json
import re
import stat
import tarfile
from pathlib import Path

BACKUP = re.compile(r'backup_(\d{14})\.tar\.gz(?:\.age)?\Z')
COMPONENTS = {'db.dump': 'db_hash', 'files.tar.gz': 'files_hash'}


def snapshot(path: Path) -> tuple[int, int, int, int]:
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise ValueError(f'{path.name}: expected a regular file')
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def archives(directory: Path) -> list[Path]:
    return sorted((path for path in directory.iterdir()
                   if BACKUP.fullmatch(path.name) and not path.is_symlink() and path.is_file()),
                  key=lambda path: path.name, reverse=True)


def verify(path: Path) -> str:
    if path.name.endswith('.age'):
        with path.open('rb') as stream:
            if not stream.read(128).startswith((b'age-encryption.org/v1\n', b'-----BEGIN AGE ENCRYPTED FILE-----')):
                raise ValueError(f'{path.name}: invalid age envelope')
        if path.stat().st_size < 256:
            raise ValueError(f'{path.name}: age archive is unexpectedly small')
        return 'age envelope; full verification requires the offline decryption key'
    hashes: dict[str, str] = {}
    manifest = None
    with tarfile.open(path, 'r|gz') as archive:
        for member in archive:
            if member.name not in (*COMPONENTS, 'manifest.json'):
                continue
            if not member.isfile():
                raise ValueError(f'{path.name}: non-file backup component')
            source = archive.extractfile(member)
            if source is None:
                raise ValueError(f'{path.name}: unreadable backup component')
            with source:
                if member.name == 'manifest.json':
                    if manifest is not None or member.size > 32 * 1024 * 1024:
                        raise ValueError(f'{path.name}: invalid manifest')
                    manifest = json.load(source)
                else:
                    if member.name in hashes:
                        raise ValueError(f'{path.name}: duplicate component')
                    digest = hashlib.sha256()
                    for chunk in iter(lambda: source.read(1024 * 1024), b''):
                        digest.update(chunk)
                    hashes[member.name] = digest.hexdigest()
    if not isinstance(manifest, dict) or not all(hashes.get(name) == manifest.get(key) and name in hashes
                                                 for name, key in COMPONENTS.items()):
        raise ValueError(f'{path.name}: missing or mismatched manifest checksums')
    return 'database and files SHA-256 verified against manifest'


def rotate(directory: Path, keep: int = 3, apply: bool = False) -> dict:
    if keep not in (2, 3):
        raise ValueError('Keep must be two or three complete backups')
    if not directory.is_dir():
        raise ValueError('Backup directory does not exist')
    items = archives(directory)
    state = {path: snapshot(path) for path in items}
    # Treat any unexpected result in the retained set as a blocker: preserve all older copies.
    kept = items[:keep]
    old = items[keep:]
    retained = [{ 'archive': path.name, 'bytes': state[path][2], 'verification': verify(path)} for path in kept]
    if old and len(retained) < keep:
        raise ValueError('Too few retained backups')
    if archives(directory) != items or any(snapshot(path) != identity for path, identity in state.items()):
        raise ValueError('Backup directory changed during verification; rerun the scan')
    removed = []
    if apply:
        for path in old:
            if snapshot(path) != state[path]:
                raise ValueError(f'{path.name}: changed before deletion')
            path.unlink()
            removed.append(path.name)
    return {'directory': str(directory.resolve()), 'kept': retained,
            'eligible_to_remove': [{'archive': path.name, 'bytes': state[path][2]} for path in old],
            'removed': removed, 'freed_bytes': sum(state[path][2] for path in old) if apply else 0,
            'estimated_reclaimable_bytes': sum(state[path][2] for path in old), 'applied': apply}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, default=Path('backups'))
    parser.add_argument('--keep', type=int, choices=(2, 3), default=3)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    try:
        result = rotate(args.directory, args.keep, args.apply)
    except (ValueError, OSError, tarfile.TarError) as exc:
        print(f'Backup rotation stopped: {exc}')
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
