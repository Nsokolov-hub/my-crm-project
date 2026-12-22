"""Public web search and safe public webpage reading for the AI assistant."""

import html
import ipaddress
import re
import socket
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from urllib.parse import urlsplit

import httpx
from defusedxml.ElementTree import fromstring

from app.assistant.chat import AssistantChatSource, ChatContext
from app.core.errors import DomainError

WEB = re.compile(
    r'\b(?:в интернете|в сети|в вебе|через интернет|в гугле|погугли|в яндексе|загугли)\b',
    re.I,
)
URL_PATTERN = re.compile(r'https?://[^\s<>"\')]+', re.I)
SCRIPT_STYLE = re.compile(r'<(?:script|style|noscript|svg|header|footer|nav)\b[^>]*>.*?</(?:script|style|noscript|svg|header|footer|nav)>', re.I | re.S)
HTML_TAGS = re.compile(r'<[^>]+>')
FILLER_PREFIX = re.compile(
    r'^(?:пожалуйста,?\s*)?(?:найди|поищи|покажи|посмотри|узнай|проверь|расскажи(?:\s+про)?|подскажи)\s+',
    re.I,
)
SITE_PREFIX = re.compile(r'^(?:официальн\w*\s+)?(?:сайт|страниц[ау])\s+', re.I)

BROWSER_UA = (
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
    'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
)
WIKI_UA = 'OGK-CRM/1.0 (https://ogk-chem.ru; public research)'
MAX_PAGE_BYTES = 180_000
MAX_EXCERPT_CHARS = 2200


def clean(value: str | None, limit: int = 650) -> str:
    return ' '.join(re.sub('<[^>]*>', ' ', html.unescape(value or '')).split())[:limit]


def _is_public_url(href: str) -> bool:
    try:
        parsed = urlsplit(href)
    except ValueError:
        return False
    if parsed.scheme not in ('http', 'https') or not parsed.hostname or '.' not in parsed.hostname:
        return False
    if parsed.username or parsed.password or '\\' in href or len(href) > 1800:
        return False
    if parsed.port not in (None, 80, 443):
        return False
    host = parsed.hostname.strip('.').casefold()
    if host in ('localhost',) or host.endswith(('.local', '.internal', '.localhost', '.lan', '.home')):
        return False
    return True


def _resolve_public_ips(hostname: str) -> bool:
    """Verify every DNS record for hostname is a globally routable IP (SSRF protection)."""
    try:
        infos = socket.getaddrinfo(hostname, None, type=socket.SOCK_STREAM)
    except OSError:
        return False
    if not infos:
        return False
    for info in infos:
        raw_ip = info[4][0]
        try:
            addr = ipaddress.ip_address(raw_ip)
        except ValueError:
            return False
        if not addr.is_global or addr.is_private or addr.is_loopback or addr.is_link_local or addr.is_reserved or addr.is_multicast:
            return False
    return True


def _extract_page_text(raw_html: str, limit: int = MAX_EXCERPT_CHARS) -> tuple[str, str]:
    title_match = re.search(r'<title[^>]*>(.*?)</title>', raw_html, re.I | re.S)
    title = clean(title_match.group(1), 160) if title_match else ''
    body = SCRIPT_STYLE.sub(' ', raw_html)
    text = HTML_TAGS.sub(' ', body)
    text = ' '.join(html.unescape(text).split())
    return title, text[:limit]


def fetch_public_page(href: str) -> tuple[str, str] | None:
    """Safely fetch a small readable excerpt from a public webpage."""
    if not _is_public_url(href):
        return None
    parsed = urlsplit(href)
    if not parsed.hostname or not _resolve_public_ips(parsed.hostname):
        return None
    try:
        with httpx.Client(
            timeout=httpx.Timeout(3.5, connect=2.0),
            trust_env=False,
            follow_redirects=False,
            headers={'User-Agent': BROWSER_UA, 'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8'},
        ) as client:
            current = href
            response: httpx.Response | None = None
            for _ in range(3):
                with client.stream('GET', current) as stream:
                    if stream.status_code in (301, 302, 303, 307, 308):
                        location = stream.headers.get('location', '')
                        if not location:
                            return None
                        next_url = str(stream.url.join(location))
                        if not _is_public_url(next_url):
                            return None
                        next_host = urlsplit(next_url).hostname
                        if not next_host or not _resolve_public_ips(next_host):
                            return None
                        current = next_url
                        continue
                    if stream.status_code >= 400:
                        return None
                    content_type = (stream.headers.get('content-type') or '').casefold()
                    if 'html' not in content_type and 'text/plain' not in content_type and 'json' not in content_type:
                        return None
                    chunks: list[bytes] = []
                    total = 0
                    for chunk in stream.iter_bytes(16384):
                        chunks.append(chunk)
                        total += len(chunk)
                        if total >= MAX_PAGE_BYTES:
                            break
                    raw = b''.join(chunks)[:MAX_PAGE_BYTES]
                    encoding = stream.encoding or 'utf-8'
                    text = raw.decode(encoding, errors='replace')
                    return _extract_page_text(text)
            _ = response
    except (httpx.HTTPError, ValueError, OSError):
        return None
    return None


def _search_bing(client: httpx.Client, query: str, *, russian_bias: bool = True) -> list[tuple[str, str, str]]:
    params = {'format': 'rss', 'q': query}
    if russian_bias:
        params['setlang'] = 'ru'
    try:
        response = client.get('https://www.bing.com/search', params=params)
        response.raise_for_status()
        items = fromstring(response.content).findall('./channel/item')[:10]
        return [
            (item.findtext('title') or '', item.findtext('description') or '', item.findtext('link') or '')
            for item in items
        ]
    except (httpx.HTTPError, ValueError, SyntaxError):
        return []


def _search_wikipedia(query: str, lang: str = 'ru') -> list[tuple[str, str, str]]:
    try:
        with httpx.Client(
            timeout=httpx.Timeout(3.5, connect=2.0),
            trust_env=False,
            headers={'User-Agent': WIKI_UA},
        ) as client:
            response = client.get(
                f'https://{lang}.wikipedia.org/w/api.php',
                params={'action': 'query', 'list': 'search', 'srsearch': query, 'format': 'json', 'srlimit': 5},
            )
            response.raise_for_status()
            rows = response.json().get('query', {}).get('search', [])
            return [
                (row.get('title', ''), row.get('snippet', ''), f"https://{lang}.wikipedia.org/?curid={int(row['pageid'])}")
                for row in rows
                if row.get('pageid')
            ]
    except (httpx.HTTPError, ValueError, TypeError, KeyError):
        return []


def results(query: str) -> list[tuple[str, tuple[int, str, str, str]]]:
    words = re.findall(r'[\w.-]{2,}', query.casefold())
    terms = {
        word[:6]
        for word in words
        if len(word) >= 3 and not re.match(r'^(список|перечень|сайт|официальн|страниц|найти|поискать|что|как|где|для|или|про)', word)
    }
    if not terms:
        terms = {word[:6] for word in words}
    found: dict[str, tuple[int, str, str, str]] = {}

    def add(title: str | None, snippet: str | None, href: str) -> None:
        title_clean, snippet_clean = clean(title), clean(snippet)
        if not _is_public_url(href) or not title_clean:
            return
        url = urlsplit(href)
        host = url.hostname or ''
        text_hay = (title_clean + ' ' + snippet_clean + ' ' + href).casefold()
        score = sum(word in text_hay for word in terms)
        if host.endswith(('.gov.ru', '.government.ru', '.consultant.ru', '.garant.ru', '.cbr.ru')) and score:
            score += 2
        existing = found.get(href)
        if existing is None or score > existing[0]:
            found[href] = (score, title_clean, snippet_clean, host)

    has_latin = bool(re.search(r'[a-z]{3,}', query, re.I))
    with httpx.Client(
        timeout=httpx.Timeout(4.0, connect=2.5),
        trust_env=False,
        headers={'User-Agent': BROWSER_UA},
    ) as client:
        for title, snippet, href in _search_bing(client, query, russian_bias=not has_latin):
            add(title, snippet, href)
        if len(found) < 4 or (found and max(item[0] for item in found.values()) == 0):
            for title, snippet, href in _search_bing(client, query, russian_bias=has_latin):
                add(title, snippet, href)

    if len(found) < 4 or (terms and found and max(item[0] for item in found.values()) < min(len(terms), 2)):
        for title, snippet, href in _search_wikipedia(query, 'ru'):
            add(title, snippet, href)
        if has_latin and len(found) < 4:
            for title, snippet, href in _search_wikipedia(query, 'en'):
                add(title, snippet, href)

    ranked = sorted(found.items(), key=lambda x: (-x[1][0], x[0]))
    if re.search(r'прекурсор', query, re.I):
        ranked.insert(
            0,
            (
                'https://www.consultant.ru/document/cons_doc_LAW_19243/',
                (
                    10,
                    'Постановление Правительства РФ № 681 · КонсультантПлюс',
                    'Справочная ссылка на перечень. Для прекурсоров проверьте списки I и IV, '
                    'примечания и редакцию документа.',
                    'www.consultant.ru',
                ),
            ),
        )
    return ranked[:8]


def _clean_search_query(question: str) -> str:
    query = URL_PATTERN.sub(' ', question)
    query = WEB.sub(' ', query)
    query = FILLER_PREFIX.sub('', query.strip())
    query = SITE_PREFIX.sub('', query.strip())
    query = ' '.join(query.strip(' ?.!').split())
    return query[:300]


def web_context(question: str) -> ChatContext:
    if re.search(r'\bbearer\s+[a-z0-9._-]{12,}', question, re.I):
        raise DomainError('SEARCH_QUERY', 'Уберите токены и секреты из поискового запроса.')

    direct_urls = [u.rstrip('.,;:!?)]') for u in URL_PATTERN.findall(question) if _is_public_url(u.rstrip('.,;:!?)]'))][:3]
    query = _clean_search_query(question)
    today = datetime.now(timezone.utc).date().isoformat()

    rows: list[dict[str, object]] = []
    sources: list[AssistantChatSource] = []
    seen_urls: set[str] = set()

    # If the user pasted public URL(s), read their content directly.
    if direct_urls:
        with ThreadPoolExecutor(max_workers=3) as pool:
            fetched = list(pool.map(fetch_public_page, direct_urls))
        for href, page in zip(direct_urls, fetched, strict=True):
            if not page:
                continue
            title, text = page
            host = urlsplit(href).hostname or href
            seen_urls.add(href)
            idx = len(rows) + 1
            rows.append({'номер': idx, 'домен': host, 'заголовок': title or host, 'содержимое': text})
            sources.append(AssistantChatSource(label=f'[{idx}] {(title or host)[:85]} · {host}', href=href, external=True))

    # Run public web search if there is a text query.
    ranked = results(query) if query else []
    top_to_fetch = [href for href, _ in ranked[:3] if href not in seen_urls]
    excerpts: dict[str, str] = {}
    if top_to_fetch:
        with ThreadPoolExecutor(max_workers=3) as pool:
            pages = list(pool.map(fetch_public_page, top_to_fetch))
        for href, page in zip(top_to_fetch, pages, strict=True):
            if page and page[1]:
                excerpts[href] = page[1][:1400]

    for href, (_, title, snippet, host) in ranked:
        if href in seen_urls:
            continue
        seen_urls.add(href)
        idx = len(rows) + 1
        entry: dict[str, object] = {'номер': idx, 'домен': host, 'заголовок': title, 'фрагмент': snippet}
        if href in excerpts:
            entry['текст_страницы'] = excerpts[href]
        rows.append(entry)
        sources.append(AssistantChatSource(label=f'[{idx}] {title[:85]} · {host}', href=href, external=True))
        if len(rows) >= 8:
            break

    return ChatContext(
        {
            'тип': 'внешний поиск',
            'текущая_дата': today,
            'поисковый_запрос': query or ', '.join(direct_urls),
            'результатов_найдено': len(rows),
        },
        {'результаты_интернета': rows} if rows else {},
        sources,
    )
