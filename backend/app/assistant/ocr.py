"""Read text and scanned pages from supplier offers with local document tools."""

import os
import re
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory

from app.assistant.observability import OCR_SECONDS
from app.core.errors import DomainError

PAGE_IMAGE_SIZE = 2400
PROCESS_TIMEOUT = 30
_LARGE_EMBEDDED_IMAGE = re.compile(r'^\s*\d+\s+\d+\s+\S+\s+(\d+)\s+(\d+)\b')


def _run(args: list[str], *, data: bytes | None = None) -> bytes:
    # Keep database credentials and the model key out of the parser's environment.
    env = {'PATH': os.environ.get('PATH', os.defpath), 'LC_ALL': 'C', 'OMP_THREAD_LIMIT': '1'}
    started = time.monotonic()
    status = 'error'
    try:
        output = subprocess.run(args, input=data, capture_output=True, check=True, env=env,
                                timeout=PROCESS_TIMEOUT).stdout
        status = 'ok'
        return output
    except FileNotFoundError:
        raise DomainError('AI_OCR_RUNTIME', 'На сервере CRM не установлен обработчик документов', 503) from None
    except subprocess.TimeoutExpired:
        raise DomainError('AI_OCR_TIMEOUT', 'Распознавание заняло слишком много времени. Загрузите файл меньшего размера',
                          422) from None
    except (subprocess.CalledProcessError, OSError):
        raise DomainError('AI_OCR_FAILED', 'Не удалось прочитать документ. Проверьте файл и защиту паролем', 422) from None
    finally:
        OCR_SECONDS.labels(status).observe(time.monotonic() - started)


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


def rows_from_tsv(tsv: str) -> str:
    """Rebuild table rows from word coordinates so a screenshot keeps its columns."""
    words: list[tuple[int, int, int, int, str]] = []
    for raw in tsv.splitlines()[1:]:
        parts = raw.split('\t')
        if len(parts) < 12:
            continue
        try:
            left, top = int(parts[6]), int(parts[7])
            width, height = int(parts[8]), int(parts[9])
            confidence = float(parts[10])
        except ValueError:
            continue
        text = parts[11].strip()
        if not text or confidence < 0 or width <= 0 or height <= 0:
            continue
        words.append((top, left, width, height, text))
    words.sort()
    rows: list[list[tuple[int, int, int, int, str]]] = []
    for word in words:
        if rows and abs(word[0] - rows[-1][0][0]) <= max(10, int(rows[-1][0][3] * 0.65)):
            rows[-1].append(word)
        else:
            rows.append([word])
    lines: list[str] = []
    for row in rows:
        row.sort(key=lambda item: item[1])
        pieces = [row[0][4]]
        for previous, word in zip(row, row[1:], strict=False):
            gap = word[1] - (previous[1] + previous[2])
            char_width = max(previous[2] / max(len(previous[4]), 1), 1)
            pieces.append('\t' if gap > char_width * 1.6 else ' ')
            pieces.append(word[4])
        lines.append(''.join(pieces))
    return '\n'.join(lines)


def _score_ocr(text: str) -> tuple[int, int, int]:
    return (sum(char.isdigit() for char in text), text.count('\t'), len(text))


def recognize_table(data: bytes) -> str:
    """Read a screenshot with two Tesseract modes in parallel and keep the richer table output."""
    def sparse_pass() -> str:
        # Sparse mode finds words in a mail client; their coordinates rebuild the offer table.
        return rows_from_tsv(_run(
            ['tesseract', 'stdin', 'stdout', '-l', 'rus+eng', '--psm', '11', 'tsv'], data=data,
        ).decode('utf-8', errors='replace'))

    with ThreadPoolExecutor(max_workers=2) as pool:
        sparse_future = pool.submit(sparse_pass)
        plain_future = pool.submit(recognize_image, data)
        table, plain = sparse_future.result(), plain_future.result()
    return table if _score_ocr(table) >= _score_ocr(plain) else plain


def pdf_page_text(path: Path, page: int) -> str:
    text, image = pdf_page_source(path, page)
    return recognize_image(image) if image is not None else text


def _has_large_embedded_image(path: Path, page_range: list[str]) -> bool:
    """Detect scanned/screenshot tables embedded inside PDFs that also have a small text header."""
    try:
        listing = _run(['pdfimages', '-list', *page_range, str(path)]).decode('utf-8', errors='replace')
    except DomainError:
        return False
    for line in listing.splitlines()[2:]:
        match = _LARGE_EMBEDDED_IMAGE.match(line)
        if match and int(match.group(1)) >= 250 and int(match.group(2)) >= 120:
            return True
    return False


def _render_pdf_page(path: Path, page_range: list[str]) -> bytes:
    with TemporaryDirectory(prefix='crm-ai-ocr-') as directory:
        target = Path(directory) / 'page'
        _run(['pdftoppm', *page_range, '-singlefile', '-scale-to', str(PAGE_IMAGE_SIZE), '-gray', str(path), str(target)])
        try:
            return target.with_suffix('.pgm').read_bytes()
        except OSError:
            raise DomainError('AI_UNREADABLE_PDF', 'Не удалось получить изображение страницы PDF', 422) from None


def pdf_page_source(path: Path, page: int) -> tuple[str, bytes | None]:
    """Use a reliable text layer, otherwise return the original page raster for OCR and vision."""
    page_range = ['-f', str(page), '-l', str(page)]
    output = _run(['pdftotext', *page_range, '-layout', '-nopgbrk', '-enc', 'UTF-8', str(path), '-'])
    text = output.decode('utf-8', errors='replace').strip()
    visible = ''.join(text.split())
    letters_and_digits = sum(char.isalnum() for char in visible)
    if letters_and_digits >= max(20, len(visible) / 2) and '\ufffd' not in text and '\0' not in text:
        # A PDF with a short text header/footer and an embedded screenshot table still needs vision.
        numeric_lines = sum(1 for line in text.splitlines() if any(ch.isdigit() for ch in line) and any(ch.isalpha() for ch in line))
        if len(visible) < 220 and numeric_lines < 1 and _has_large_embedded_image(path, page_range):
            return text, _render_pdf_page(path, page_range)
        return text, None

    return '', _render_pdf_page(path, page_range)
