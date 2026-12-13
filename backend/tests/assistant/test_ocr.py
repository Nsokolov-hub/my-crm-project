from pathlib import Path
from unittest.mock import patch

from app.assistant.ocr import pdf_page_count, pdf_page_text, recognize_image


def test_pdf_uses_text_layer_with_column_spacing():
    text = 'ООО Бумага\nПапка архивная      00042      3 уп.      120.75 RUB/уп.'
    with patch('app.assistant.ocr._run', side_effect=[b'Pages: 2\n', text.encode()]) as run:
        path = Path('/tmp/sample.pdf')
        assert pdf_page_count(path) == 2
        assert pdf_page_text(path, 2) == text
    assert [call.args[0][0] for call in run.call_args_list] == ['pdfinfo', 'pdftotext']
    assert run.call_args.args[0][1:5] == ['-f', '2', '-l', '2']


def test_pdf_without_text_rasterizes_and_feeds_ocr():
    seen = []

    def run(args: list[str], *, data: bytes | None = None) -> bytes:
        seen.append(args[0])
        if args[0] == 'pdftotext':
            return b'\x0c'
        if args[0] == 'pdftoppm':
            Path(args[-1]).with_suffix('.pgm').write_bytes(b'raster page')
            return b''
        assert args[1:8] == ['stdin', 'stdout', '-l', 'rus+eng', '--psm', '3', '-c']
        assert data in (b'raster page', b'image bytes')
        return 'Папка архивная      00042      120.75 RUB/уп.\n'.encode()

    with patch('app.assistant.ocr._run', side_effect=run):
        expected = 'Папка архивная      00042      120.75 RUB/уп.'
        assert pdf_page_text(Path('/tmp/scan.pdf'), 1) == expected
        assert recognize_image(b'image bytes') == expected
    assert seen == ['pdftotext', 'pdftoppm', 'tesseract', 'tesseract']
