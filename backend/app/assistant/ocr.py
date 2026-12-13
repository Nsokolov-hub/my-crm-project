"""Read text and scanned pages from supplier offers with local document tools."""

import os
import re
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from app.core.errors import DomainError

PAGE_IMAGE_SIZE = 2400
PROCESS_TIMEOUT = 30


def _run(args: list[str], *, data: bytes | None = None) -> bytes:
    # Keep database credentials and the model key out of the parser's environment.
    env = {'PATH': os.environ.get('PATH', os.defpath), 'LC_ALL': 'C', 'OMP_THREAD_LIMIT': '1'}
    try:
        return subprocess.run(args, input=data, capture_output=True, check=True, env=env,
                              timeout=PROCESS_TIMEOUT).stdout
    except FileNotFoundError:
        raise DomainError('AI_OCR_RUNTIME', 'На сервере CRM не установлен обработчик документов', 503) from None
    except subprocess.TimeoutExpired:
        raise DomainError('AI_OCR_TIMEOUT', 'Распознавание заняло слишком много времени. Загрузите файл меньшего размера',
                          422) from None
    except (subprocess.CalledProcessError, OSError):
        raise DomainError('AI_OCR_FAILED', 'Не удалось прочитать документ. Проверьте файл и защиту паролем', 422) from None


def pdf_page_count(path: Path) -> int:
    info = _run(['pdfinfo', str(path)])
    match = re.search(rb'^Pages:\s*(\d+)', info, re.MULTILINE)
    if not match:
        raise DomainError('AI_UNREADABLE_PDF', 'Не удалось определить число страниц PDF', 422)
    return int(match.group(1))


def recognize_image(data: bytes) -> str:
    output = _run(['tesseract', 'stdin', 'stdout', '-l', 'rus+eng', '--psm', '3',
                   '-c', 'preserve_interword_spaces=1'], data=data)
    return output.decode('utf-8', errors='replace').strip()


def pdf_page_text(path: Path, page: int) -> str:
    page_range = ['-f', str(page), '-l', str(page)]
    output = _run(['pdftotext', *page_range, '-layout', '-nopgbrk', '-enc', 'UTF-8', str(path), '-'])
    text = output.decode('utf-8', errors='replace').strip()
    visible = ''.join(text.split())
    letters_and_digits = sum(char.isalnum() for char in visible)
    if letters_and_digits >= max(20, len(visible) / 2) and '\ufffd' not in text and '\0' not in text:
        return text

    with TemporaryDirectory(prefix='crm-ai-ocr-') as directory:
        target = Path(directory) / 'page'
        _run(['pdftoppm', *page_range, '-singlefile', '-scale-to', str(PAGE_IMAGE_SIZE), '-gray', str(path), str(target)])
        try:
            data = target.with_suffix('.pgm').read_bytes()
        except OSError:
            raise DomainError('AI_UNREADABLE_PDF', 'Не удалось получить изображение страницы PDF', 422) from None
        return recognize_image(data)
