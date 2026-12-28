"""Public search and bounded verification of selected technical publishers."""

import html
import io
import ipaddress
import re
import socket
import time
from collections import OrderedDict
from datetime import datetime, timezone
from functools import lru_cache
from html.parser import HTMLParser
from threading import BoundedSemaphore, Lock
from urllib.parse import parse_qs, urljoin, urlsplit

import httpx
from defusedxml.ElementTree import fromstring
from PIL import Image

from app.assistant.chat import AssistantChatSource, ChatContext
from app.assistant.observability import WEB_SECONDS
from app.core.errors import DomainError

WEB = re.compile(r'\b(?:в интернете|в сети|в вебе|через интернет|в гугле|погугли)\b', re.I)
PRIVATE = re.compile(
    r'\b[^\s@]+@[^\s@]+\.[^\s@]+\b|\bbearer\s+\S+|'
    r'\b(?:пароль|password|api[_ -]?key|токен|token|secret)\s*[:=]\s*\S+|'
    r'\+\d[\d ()-]{9,}', re.I,
)


def clean(value: str | None) -> str:
    return ' '.join(re.sub('<[^>]*>', ' ', html.unescape(value or '')).split())[:900]


def public_host(host: str | None) -> bool:
    if not host or '.' not in host or host.endswith(('.local', '.internal', '.localhost', '.lan')):
        return False
    try:
        return ipaddress.ip_address(host).is_global
    except ValueError:
        return True


def safe_result(href: str) -> str | None:
    try:
        # DuckDuckGo decorates destinations via a public redirect; store the destination only.
        if href.startswith('//'):
            href = 'https:' + href
        parsed = urlsplit(href)
        if parsed.hostname in ('duckduckgo.com', 'html.duckduckgo.com') and parsed.path.startswith('/l/'):
            href = parse_qs(parsed.query).get('uddg', [''])[0]
            parsed = urlsplit(href)
        if (parsed.scheme not in ('http', 'https') or not public_host(parsed.hostname) or parsed.username
                or parsed.password or '\\' in href or len(href) > 1800):
            return None
        return href
    except ValueError:
        return None


class DuckDuckGoResults(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.items: list[list[str]] = []
        self.reading: tuple[str, str] | None = None
        self.buffer: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        fields = dict(attrs)
        classes = (fields.get('class') or '').split()
        if 'result__a' in classes and tag == 'a':
            self.items.append([fields.get('href') or '', '', ''])
            self.reading, self.buffer = (tag, 'title'), []
        elif 'result__snippet' in classes and self.items:
            self.reading, self.buffer = (tag, 'snippet'), []

    def handle_data(self, data: str) -> None:
        if self.reading:
            self.buffer.append(data)

    def handle_endtag(self, tag: str) -> None:
        if self.reading and tag == self.reading[0] and self.items:
            self.items[-1][1 if self.reading[1] == 'title' else 2] = ' '.join(self.buffer)
            self.reading = None


def results(query: str) -> list[tuple[str, tuple[int, str, str, str]]]:
    words = re.findall(r'[\w-]{3,}', query.casefold())
    terms = {s[:5] for s in words if not re.match(r'^(список|перечень|сайт|официальн|страниц|найти)', s)}
    found: dict[str, tuple[int, str, str, str]] = {}

    def add(title: str | None, snippet: str | None, href: str) -> None:
        title, snippet = clean(title), clean(snippet)
        destination = safe_result(href)
        if not title or not destination:
            return
        host = urlsplit(destination).hostname or ''
        # Providers already rank relevance; use token overlap only to order their results, not as a hard filter.
        score = sum(word in (title+' '+snippet+' '+host).casefold() for word in terms)
        found[destination] = (score, title, snippet, host)

    with httpx.Client(timeout=httpx.Timeout(4, connect=2.5), trust_env=False,
                      headers={'User-Agent': 'OGK-CRM/1.0 (public search)'}) as client:
        try:
            response = client.get('https://www.bing.com/search',
                                  params={'format': 'rss', 'q': query, 'setlang': 'ru'})
            response.raise_for_status()
            for item in fromstring(response.content).findall('./channel/item')[:10]:
                add(item.findtext('title'), item.findtext('description'), item.findtext('link') or '')
        except (httpx.HTTPError, ValueError, SyntaxError):
            pass
        if len(found) < 3 or max(row[0] for row in found.values()) < min(len(terms), 2):
            try:
                response = client.get('https://html.duckduckgo.com/html/', params={'q': query, 'kl': 'ru-ru'})
                response.raise_for_status()
                parser = DuckDuckGoResults()
                parser.feed(response.text)
                for href, title, snippet in parser.items[:10]:
                    add(title, snippet, href)
            except (httpx.HTTPError, ValueError):
                pass
        if len(found) < 3 or max(row[0] for row in found.values()) < min(len(terms), 2):
            language = 'ru' if re.search(r'[а-яё]', query, re.I) else 'en'
            try:
                response = client.get(f'https://{language}.wikipedia.org/w/api.php', params={
                    'action': 'query', 'list': 'search', 'srsearch': query, 'format': 'json', 'srlimit': 5})
                response.raise_for_status()
                for row in response.json()['query']['search']:
                    add(row['title'], row['snippet'], f"https://{language}.wikipedia.org/?curid={int(row['pageid'])}")
            except (httpx.HTTPError, ValueError, TypeError, KeyError):
                pass
    return sorted(found.items(), key=lambda row: -row[1][0])[:8]


def search_query(question: str) -> str:
    query = WEB.sub(' ', question)
    query = ' '.join(re.sub(r'^(пожалуйста,?\s*)?(найди|поищи|покажи|посмотри)\s+', '', query.strip(),
                            flags=re.I).strip(' ?.').split())
    query = re.sub(r'^(?:официальн\w*\s+)?(?:сайт|страниц[ау])\s+', '', query, flags=re.I)

    def public_url(match: re.Match[str]) -> str:
        # Search for a public domain and path. Query strings and credentials may contain secrets.
        try:
            parsed = urlsplit(match.group())
            if not public_host(parsed.hostname) or parsed.username or parsed.password:
                return ' '
            return f'{parsed.hostname}{parsed.path}'
        except ValueError:
            return ' '

    query = re.sub(r'https?://[^\s]+', public_url, query, flags=re.I)
    query = ' '.join(PRIVATE.sub(' ', query).split())
    return query[:1200].strip()


_cache: OrderedDict[str, tuple[float, list]] = OrderedDict()
_cache_lock = Lock()
_web_slots = BoundedSemaphore(3)


def cached_results(query: str):
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(query)
        if hit and now - hit[0] < 300:
            _cache.move_to_end(query)
            return hit[1]
    start = time.monotonic()
    items = results(query)
    WEB_SECONDS.labels('ok' if items else 'empty').observe(time.monotonic() - start)
    if items:
        with _cache_lock:
            _cache[query] = (now, items)
            _cache.move_to_end(query)
            while len(_cache) > 128:
                _cache.popitem(last=False)
    return items


# An allowlist is deliberately used for server-side retrieval. Other public links remain search candidates.
TECHNICAL_PUBLISHERS = frozenset({
    'sigmaaldrich.com', 'merckmillipore.com', 'thermofisher.com', 'fishersci.com', 'tcichemicals.com',
    'caymanchem.com', 'labequip.com', 'alfa.com', 'vwr.com', 'avantorsciences.com', 'agilent.com',
    'restek.com', 'chemicalbook.com', 'pubchem.ncbi.nlm.nih.gov',
    'echa.europa.eu', 'nist.gov', 'epa.gov',
})


class TechnicalText(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.hidden: str | None = None
        self.parts: list[str] = []
        self.image: str | None = None

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag == 'meta' and (attributes.get('property') or attributes.get('name')) == 'og:image':
            self.image = attributes.get('content')
        if tag in ('script', 'style', 'noscript', 'template'):
            self.hidden = tag

    def handle_endtag(self, tag):
        if tag == self.hidden:
            self.hidden = None

    def handle_data(self, data):
        if not self.hidden:
            text = ' '.join(data.split())
            if text:
                self.parts.append(text)


def technical_url(href: str) -> bool:
    try:
        parsed = urlsplit(href)
        host = parsed.hostname or ''
        return bool(safe_result(href) and parsed.scheme == 'https' and parsed.port in (None, 443)
                    and (host in TECHNICAL_PUBLISHERS or host.removeprefix('www.') in TECHNICAL_PUBLISHERS))
    except ValueError:
        return False


def public_destination(href: str) -> bool:
    if not technical_url(href):
        return False
    host = urlsplit(href).hostname
    try:
        addresses = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM) if host else []
        return bool(addresses) and all(ipaddress.ip_address(row[4][0]).is_global for row in addresses)
    except (OSError, ValueError):
        return False


@lru_cache(maxsize=256)
def official_page(href: str, query: str, time_bucket: int) -> tuple[str, str | None] | None:
    if not public_destination(href):
        return None
    try:
        deadline = time.monotonic() + 5
        data = bytearray()
        with httpx.Client(timeout=httpx.Timeout(4, connect=2), trust_env=False, follow_redirects=False,
                          headers={'User-Agent': 'OGK-CRM/1.0 (technical source verification)'}) as client:
            with client.stream('GET', href) as response:
                response.raise_for_status()
                if 'text/html' not in response.headers.get('content-type', '').lower():
                    return None
                for part in response.iter_bytes(32_768):
                    if len(data) + len(part) > 750_000 or time.monotonic() > deadline:
                        break
                    data.extend(part)
        parser = TechnicalText()
        parser.feed(data.decode('utf-8', 'replace'))
        terms = set(re.findall(r'[a-zA-Zа-яА-Я0-9.-]{3,}', query.casefold())) - {
            'sds', 'manufacturer', 'product', 'catalog', 'specification', 'chemical', 'technical', 'storage', 'temperature',
        }
        if not terms:
            return None
        text = ' '.join(parser.parts)
        positions = [match.start() for term in terms for match in re.finditer(re.escape(term), text.casefold())]
        if not positions:
            return None
        # Retain the most relevant section of the retrieved page, not the search provider's text.
        def score(position: int) -> int:
            part = text[max(0, position - 300):position + 700].casefold()
            return sum(term in part for term in terms) + sum(keyword in part for keyword in ('cas', 'storage', 'formula', 'sds', 'purity', 'specification'))
        position = max(positions, key=score)
        image = urljoin(href, parser.image) if parser.image else None
        return text[max(0, position - 300):position + 700].strip(), image if image and technical_url(image) else None
    except (httpx.HTTPError, OSError, ValueError):
        return None


def official_excerpt(href: str, query: str, time_bucket: int) -> str | None:
    page = official_page(href, query, time_bucket)
    return page[0] if page else None


@lru_cache(maxsize=128)
def product_image(href: str, time_bucket: int) -> bytes | None:
    if not public_destination(href):
        return None
    try:
        deadline = time.monotonic() + 5
        data = bytearray()
        with httpx.Client(timeout=httpx.Timeout(4, connect=2), trust_env=False, follow_redirects=False) as client:
            with client.stream('GET', href) as response:
                response.raise_for_status()
                if response.headers.get('content-type', '').split(';')[0].lower() not in ('image/jpeg', 'image/png', 'image/webp'):
                    return None
                for part in response.iter_bytes(32_768):
                    if len(data) + len(part) > 2_000_000 or time.monotonic() > deadline:
                        return None
                    data.extend(part)
        with Image.open(io.BytesIO(data)) as image:
            if image.width * image.height > 12_000_000:
                return None
            image.thumbnail((320, 320))
            output = io.BytesIO()
            image.convert('RGB').save(output, format='JPEG', quality=75)
        return output.getvalue()
    except (httpx.HTTPError, OSError, ValueError, Image.DecompressionBombError):
        return None


def product_queries(context: ChatContext, question: str) -> list[str]:
    """Send only public chemical and exact product identifiers from authorized projections."""
    cas_pattern = r'\b\d{2,7}-\d{2}-\d\b'
    explicit = list(dict.fromkeys(re.findall(cas_pattern, question)))
    suffix = 'SDS storage temperature' if re.search(r'хранени|температур', question, re.I) else 'SDS catalog specification'
    if re.search(r'coa|сертификат|чистот', question, re.I):
        suffix = 'CoA product specification'
    if not explicit and not re.search(r'товар|реактив|номенклатур|артикул|cas|хранени|sds|coa|производител|каталог|характеристик', question, re.I):
        return []
    exact, substances = [], []
    for key in ('номенклатура', 'позиции', 'позиции_текущих_заявок', 'позиции_КП'):
        for row in context.tables.get(key, []):
            cas = str(row.get('CAS') or '')
            if explicit and cas not in explicit:
                continue
            article = str(row.get('артикул') or '')
            maker = str(row.get('производитель') or '')
            if maker and re.fullmatch(r'[A-Za-z0-9._/-]{2,50}', article) and re.fullmatch(r'[\w .&-]{2,80}', maker):
                exact.append(f'{maker} {article} {cas if re.fullmatch(cas_pattern, cas) else ""} {suffix}'.strip())
            elif re.fullmatch(cas_pattern, cas):
                substances.append(f'{cas} {suffix}')
    substances.extend(f'{cas} {suffix}' for cas in explicit)
    return list(dict.fromkeys(exact + substances))[:3]


def web_context(question: str, previous_public: str | None = None) -> ChatContext:
    if not _web_slots.acquire(timeout=2):
        raise DomainError('AI_WEB_BUSY', 'Внешний поиск временно занят', 429)
    try:
        return _web_context(question, previous_public)
    finally:
        _web_slots.release()


def _web_context(question: str, previous_public: str | None = None) -> ChatContext:
    query = search_query(question)
    if not query:
        raise DomainError('SEARCH_QUERY', 'Укажите название сайта или публичный поисковый запрос.')
    # Short follow-ups can reuse an earlier, explicitly sent web query in the same general chat.
    if previous_public and (len(query.split()) <= 7 or re.match(r'^(а |и |также |а что|а какой|а если)', query, re.I)):
        previous = search_query(previous_public)
        if previous and query.casefold() not in previous.casefold():
            query = f'{previous[:650]} {query}'[:1200]
    rows, sources = [], []
    attempts = 0
    for i, (href, (_, title, snippet, host)) in enumerate(cached_results(query), 1):
        excerpt = None
        if attempts < 2 and technical_url(href):
            attempts += 1
            excerpt = official_excerpt(href, query, int(time.monotonic() // 300))
        rows.append({'номер': i, 'домен': host, 'заголовок': title, 'фрагмент': excerpt or snippet,
            'тип': 'полученный фрагмент страницы; проверьте идентичность товара' if excerpt else 'поисковый сниппет; требуется проверка страницы',
            'получено': datetime.now(timezone.utc).isoformat()})
        sources.append(AssistantChatSource(label=f'[{i}] {title[:85]} · {host}', href=href, external=True))
    return ChatContext(
        {'тип': 'внешний поиск', 'контекст_ограничен': True, 'результаты_получены': bool(rows)},
        {'результаты_интернета': rows}, sources, mode='web',
    )
