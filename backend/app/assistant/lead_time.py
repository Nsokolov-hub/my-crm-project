"""Preserve the printed lead time. Use the upper bound only for unambiguous calendar periods."""

import re

_PERIOD = re.compile(
    r'(?:(?:within|up to|до|от|в течение)\s+)?([1-9][0-9]{0,3})'
    r'(?:\s*(?:[-‐‑‒–—−]|to|до)\s*([1-9][0-9]{0,3}))?\s*'
    r'(?:calendar\s+|календарн(?:ых|ый|ого)\s+)?'
    r'(?:(weeks?|wks?|недел[яиюь]|нед)|days?|день|дня|дней|дн)\.?', re.I)
DOCUMENT_LEAD = re.compile(
    r'^[ \t]*(?:общий\s+)?(?:срок\s+(?:поставки|доставки)|delivery(?:\s+time)?|lead\s*time|time\s*line)'
    r'[ \t]*[:–—-][ \t]*([^\r\n]{1,100})$', re.I | re.M)


def lead_range(raw: str | None) -> tuple[int | None, int] | None:
    text = (raw or '').strip()
    match = _PERIOD.fullmatch(text)
    if not match or (not match[2] and text.lower().startswith('от ')):
        return None
    low, high, weeks = match.groups()
    if high and int(high) < int(low):
        return None
    factor = 7 if weeks else 1
    minimum = None if text.lower().startswith(('до ', 'within ', 'up to ', 'в течение ')) else int(low) * factor
    maximum = int(high or low) * factor
    return (minimum, maximum) if maximum <= 3660 else None


def lead_days(raw: str | None) -> int | None:
    bounds = lead_range(raw)
    return bounds[1] if bounds else None
