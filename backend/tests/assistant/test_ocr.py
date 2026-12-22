import base64
import io
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from app.assistant.inference import scanned_parts
from app.assistant.ocr import pdf_page_count, pdf_page_text, recognize_image, rows_from_tsv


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


def test_screenshot_words_keep_table_columns():
    header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext'
    words = [
        (10, 12, 120, 'Monoethanolamine'), (136, 12, 24, 'RS'), (220, 12, 70, '1445925'),
        (360, 12, 60, '63,860'),
        (10, 40, 110, 'Sulfamethazine'), (128, 40, 24, 'RS'), (220, 40, 60, '162900'),
        (360, 40, 60, '29,150'),
    ]
    lines = [header]
    for left, top, width, text in words:
        lines.append(f'5\t1\t1\t1\t1\t1\t{left}\t{top}\t{width}\t16\t90\t{text}')
    table = rows_from_tsv('\n'.join(lines))
    assert 'Monoethanolamine RS\t1445925\t63,860' in table
    assert 'Sulfamethazine RS\t162900\t29,150' in table


def test_scanned_offer_keeps_visual_even_if_ocr_failed():
    source = io.BytesIO()
    Image.new('RGB', (3000, 1800), color='white').save(source, 'PNG')
    with patch('app.assistant.inference.recognize_table', return_value=''):
        part = list(scanned_parts(source.getvalue(), 2))[0]
    assert part.page == 2
    data = base64.b64decode(part.content[1]['image_url']['url'].split(',', 1)[1])
    with Image.open(io.BytesIO(data)) as picture:
        assert picture.width <= 2200
        assert picture.width * picture.height <= 3_000_000


def test_pdf_with_header_text_and_large_embedded_image_uses_vision():
    from app.assistant.ocr import pdf_page_source

    listing = (
        'page   num  type   width height color comp bpc  enc interp  object ID x-ppi y-ppi size ratio\n'
        '--------------------------------------------------------------------------------------------\n'
        '   1     0 image    1200   600  rgb     3   8  jpeg   no         7  0   150   150  84K 3.9%\n'
    ).encode()

    def run(args: list[str], *, data: bytes | None = None) -> bytes:
        if args[0] == 'pdftotext':
            return 'Commercial Offer ChemLab GmbH\nBerlin Germany\ninfo@chemlab.de'.encode()
        if args[0] == 'pdfimages':
            return listing
        if args[0] == 'pdftoppm':
            Path(args[-1]).with_suffix('.pgm').write_bytes(b'embedded table image')
            return b''
        raise AssertionError(args)

    with patch('app.assistant.ocr._run', side_effect=run):
        text, image = pdf_page_source(Path('/tmp/mixed.pdf'), 1)
    assert 'ChemLab' in text
    assert image == b'embedded table image'


def test_offer_line_normalizes_euro_numbers_currency_symbols_and_delivery_days():
    from app.assistant.inference import OfferLine

    line = OfferLine.model_validate({
        'name': 'Acetonitrile', 'article': '00045', 'cas': '75-05-8',
        'packaging': '2.5 L', 'quantity': '2', 'quantity_basis': 'package',
        'unit_price': '€1.250,50', 'price_basis': 'package',
        'currency': '€', 'delivery_days': '14',
    })
    assert line.unit_price == '1250.50'
    assert line.currency == 'EUR'
    assert line.delivery_days == 14

    zero_days = OfferLine.model_validate({
        'name': 'Ethanol', 'article': None, 'cas': None,
        'packaging': '1 L', 'quantity': None, 'quantity_basis': None,
        'unit_price': '350,00', 'price_basis': 'package',
        'currency': 'руб.', 'delivery_days': 0,
    })
    assert zero_days.currency == 'RUB'
    assert zero_days.delivery_days is None

