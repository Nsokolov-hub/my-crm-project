"""Conservative evidence and commercial checks for supplier quotations."""

import re
from decimal import Decimal, InvalidOperation

from app.assistant.lead_time import lead_range

CAS_TOKEN = re.compile(r'(?<!\d)\d{2,7}\s*[-‐‑–—]\s*\d{2}\s*[-‐‑–—]\s*\d(?!\d)')
DASHES = str.maketrans({'‐': '-', '‑': '-', '–': '-', '—': '-'})


def cas_numbers(raw: str | None) -> list[str]:
    result = []
    for token in CAS_TOKEN.findall(raw or ''):
        token = ''.join(token.translate(DASHES).split())
        digits = token.replace('-', '')
        checksum = sum(int(digit) * index for index, digit in enumerate(reversed(digits[:-1]), start=1)) % 10
        if checksum == int(digits[-1]) and token not in result:
            result.append(token)
    return result


def single_cas(raw: str | None) -> str | None:
    numbers = cas_numbers(raw)
    printed = {''.join(token.translate(DASHES).split()) for token in CAS_TOKEN.findall(raw or '')}
    return numbers[0] if len(numbers) == 1 and len(printed) == 1 else None


_LABELS = {
    'quotation_number': r'(?:quotation|offer|quote)\s*(?:no\.?|number|#)|номер\s*кп|кп\s*№',
    'quotation_date': r'(?:quotation|offer|quote)\s*date|дата\s*кп',
    'validity': r'(?:offer\s*|quotation\s*)?validity|valid\s+(?:until|for)|срок\s+действия\s*(?:кп)?',
    'delivery_terms': r'(?:delivery|shipping)\s+terms|условия\s+(?:поставки|доставки)',
    'freight': r'shipping(?:\s+(?:charges?|costs?))?|freight(?:\s+(?:charges?|costs?))?|delivery\s+(?:cost|charges?)|стоимость\s+доставки|доставка|фрахт',
    'total_amount': r'grand\s*total|total\s+(?:amount|price)|итоговая\s+сумма|итого',
}
_PATTERNS = {
    key: re.compile(r'^[ \t]*(?:\d+(?:[.)][ \t]*|\t+))?(?:' + label + r')'
                    r'(?:[ \t]*[:–—=][ \t]*|\t+)([^\r\n]{1,200})', re.I | re.M)
    for key, label in _LABELS.items()
}


def printed_metadata(text: str, values: dict[str, list[str]]) -> None:
    for key, pattern in _PATTERNS.items():
        for match in pattern.finditer(text):
            value = ' '.join(match[1].split())
            if value and value not in values.setdefault(key, []):
                values[key].append(value)


def document_checks(metadata: dict, printed: dict[str, list[str]]) -> tuple[dict, list[str]]:
    """Keep every distinct assertion when a document states different terms."""
    output = dict(metadata)
    warnings = []
    labels = {'freight': 'стоимость доставки', 'validity': 'срок действия КП',
              'delivery_terms': 'условия поставки', 'total_amount': 'общая стоимость'}
    for key, values in printed.items():
        if len(values) == 1:
            output[key] = values[0]
        elif len(values) > 1:
            if key == 'validity':
                ranges = [lead_range(value) for value in values]
                if ranges[0] and all(bounds == ranges[0] for bounds in ranges):
                    output[key] = values[0]
                    continue
            output[key] = None
            warnings.append(f'Противоречие ({labels.get(key, key)}): ' + ' / '.join(values) + '. Сверьте исходник.')
    return output, warnings


def amount_warning(row: dict) -> str | None:
    """Compare only amounts expressed in the same explicitly stated quantity and price units."""
    if not all(row.get(key) is not None for key in ('quantity', 'unit_price', 'line_total')):
        return None
    if not row.get('price_basis') or row.get('quantity_basis') != row.get('price_basis'):
        return None
    try:
        quantity, price, printed = (Decimal(str(row[key]).replace(',', '.'))
                                    for key in ('quantity', 'unit_price', 'line_total'))
        if quantity * price != printed:
            return f'Цена × количество = {quantity * price}; сумма по КП = {printed}. Сверьте исходник.'
    except InvalidOperation:
        return 'Не удалось проверить сумму позиции по исходнику.'
    return None


def monetary_amount(raw: str | None, currency: str | None = None) -> tuple[Decimal, str] | None:
    """Accept only a single printed number and an explicit ISO currency or unambiguous symbol."""
    text = (raw or '').strip()
    codes = set(re.findall(r'(?<![A-Z])[A-Z]{3}(?![A-Z])', text))
    for symbol, symbol_currency in (('₹', 'INR'), ('€', 'EUR'), ('£', 'GBP'), ('₽', 'RUB')):
        if symbol in text:
            codes.add(symbol_currency)
            text = text.replace(symbol, '')
    if len(codes) > 1:
        return None
    code = next(iter(codes), currency)
    if not code:
        return None
    if codes:
        text = text.replace(code, '').strip()
    if re.fullmatch(r'\d{1,3}(?:,\d{3})+(?:\.\d+)?', text):
        text = text.replace(',', '')
    elif re.fullmatch(r'\d{1,3}(?: \d{3})+(?:[.,]\d+)?', text):
        text = text.replace(' ', '').replace(',', '.')
    elif re.fullmatch(r'\d+(?:[.,]\d+)?', text):
        text = text.replace(',', '.')
    else:
        return None
    try:
        amount = Decimal(text)
    except InvalidOperation:
        return None
    return (amount, code) if amount >= 0 else None
