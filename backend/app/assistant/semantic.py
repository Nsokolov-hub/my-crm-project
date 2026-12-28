"""Hybrid retrieval over compact encrypted sparse document vectors.

The semantic dimensions are domain concepts and distributional query expansion learned
from co-occurrences in the accessible corpus. They need neither an embedding endpoint
nor an additional model. CAS and catalogue identifiers remain exact constraints.
"""

import json
import math
import re
import unicodedata
import zlib
from collections import Counter
from dataclasses import dataclass
from typing import Iterable

INDEX_VERSION = 1
_WORDS = re.compile(r'[a-zа-я]+(?:\d+[a-zа-я]*)*|\d+', re.I)
_CAS = re.compile(r'(?<!\d)\d{2,7}-\d{2}-\d(?!\d)')
_CODE = re.compile(r'(?<!\w)[a-zа-я0-9]+(?:[-./_][a-zа-я0-9]+)*(?!\w)', re.I)
_MEASURE = re.compile(r'^\d+(?:[.,]\d+)?(?:kg|g|mg|ml|l|mm|cm|ppm|mol|nm|г|мг|кг|мл|л|см|мм|мкг|моль)$', re.I)
_STOP = frozenset('''а без был была были было быть в вам вас во вот все всего вы где да для до его ее есть еще же за
и из или им их к как какая какие какой какую когда кто ли либо мне может мы на над надо наш наше наши
не нет ни но ну о об обо один он она они от по под при про раз с сам себе себя сколько со так также
там то тоже только тут ты у уже хотя чем что чтобы эта эти это этот я является являются найди найти
покажи покажите расскажи объясни скажи подскажи известно сказано документ документы данные информации
информация запрос вопрос ответ нужно необходима нужно можно пожалуйста какой-либо какие-либо
какова каков каким каких какой какова ознакомиться согласно узнать посмотреть указано
and are as at be been but by can could did do does for from had has have he her here how i if in is it its
may me my no not of on or our should so than that the their them then there these they this those to too us
was we were what when where which who will with would you your show tell find please document information data'''.split())
_RU_ENDINGS = (
    'иями', 'ями', 'ами', 'иях', 'ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ую', 'юю',
    'ая', 'яя', 'ое', 'ее', 'ые', 'ие', 'ий', 'ый', 'ой', 'ей', 'ов', 'ев', 'ам', 'ям', 'ах', 'ях',
    'ом', 'ем', 'ою', 'ею', 'ию', 'ия', 'ии', 'ье', 'ья', 'ью', 'ы', 'и', 'а', 'я', 'у', 'ю', 'е', 'о',
)
_EN_ENDINGS = ('ingly', 'edly', 'ing', 'ers', 'ies', 'ed', 'es', 's')

# Canonical bilingual concepts bridge product documentation and colloquial questions.
# Each dimension is independent; e.g. shelf life, offer validity and delivery time never share a feature.
_CONCEPTS = {
    'storage': r'хранен\w*|хранит\w*|хран\w*|складирован\w*|storage|store[ds]?|shelf storage',
    'temperature': r'температур\w*|охлажд\w*|замораж\w*|морозиль\w*|холодиль\w*|refrigerat\w*|temperatur\w*|freeze\w*|frozen|cooling',
    'transport': r'транспортиров\w*|перевоз\w*|перемещ\w* груз\w*|transport\w*|handling',
    'shelf_life': r'срок\w* годност\w*|годен до|просроч\w*|срок\w* хранен\w*|shelf.?life|expir\w*|use by|best before',
    'lead_time': r'срок\w* (?:постав\w*|отгруз\w*|достав\w*)|период\w* (?:постав\w*|ожидан\w*)|жда\w+|ожидан\w*|lead.?time|delivery time|shipping time|time to deliver|turnaround time',
    'delivery': r'поставк\w*|достав\w*|отгруз\w*|shipping|shipment\w*|dispatch\w*|deliver\w*',
    'stock': r'наличи\w*|наличеств\w*|остат\w*|на складе|доступност\w*|in stock|availab\w*|inventory|stock',
    'offer_validity': r'срок\w* действ\w* (?:кп|квот\w*|предложен\w*)|действи\w* (?:кп|квот\w*|предложен\w*)|valid until|quotation validity|offer validity|validity period',
    'packing': r'фасовк\w*|упаков\w*|тар[аеуы]|тарой|бутыл\w*|флакон\w*|канистр\w*|барабан\w*|packaging|pack size|container\w*|bottle\w*|vial\w*|drum\w*',
    'quantity': r'количеств\w*|объем\w*|масса|массой|вес\w*|quantity|amount|volume|weight|net weight',
    'purity': r'чистот\w*|дол[яюеи] основного|приме[сш]\w*|purity|assay|impurit\w*|grade',
    'concentration': r'концентрац\w*|молярност\w*|процент\w* содержан\w*|concentrat\w*|molarity|content',
    'composition': r'состав\w*|компонент\w*|ингредиент\w*|смес[ьи]|composition|component\w*|ingredient\w*|mixture\w*',
    'solubility': r'растворим\w*|растворяет\w*|растворен\w*|solubilit\w*|soluble|dissolv\w*',
    'appearance': r'внешн\w* вид|цвет\w*|агрегатн\w* состояни\w*|appearance|physical state|colou?r\w*',
    'identity': r'идентифик\w*|наименован\w*|веществ\w*|номенклатур\w*|substance|compound|chemical name|identity|identification',
    'manufacturer': r'производител\w*|изготовител\w*|бренд\w*|торгов\w* марк\w*|manufactur\w*|producer|brand',
    'article': r'артикул\w*|каталожн\w* номер\w*|код товара|sku|catalog(?:ue)? number|part number|product code',
    'supplier': r'поставщик\w*|контрагент\w*|дистрибьютор\w*|supplier\w*|vendor\w*|distributor\w*',
    'customer': r'клиент\w*|покупател\w*|заказчик\w*|customer\w*|client\w*|buyer\w*',
    'purchase': r'закуп\w*|закупоч\w*|покупк\w*|приобрет\w*|procurement|purchas\w*|sourcing',
    'sale': r'продаж\w*|реализац\w*|продан\w*|продать|sales?|sold|sell\w*',
    'price': r'стоимост\w*|цен[аыеуой]|ценник\w*|расценк\w*|price\w*|pricing|cost\w*',
    'discount': r'скидк\w*|снижен\w* цен\w*|удешев\w*|discount\w*|price reduction',
    'currency': r'валют\w*|валютн\w* курс\w*|курс обмена|currency|exchange rate|conversion rate',
    'payment': r'оплат\w*|плат[её]ж\w*|деньг\w*|платить|payment\w*|pay(?:ing|able)?',
    'prepayment': r'предоплат\w*|предварительн\w* оплат\w*|аванс\w*|оплат\w* (?:до|перед) (?:отгруз\w*|постав\w*|достав\w*)|advance payment|pre.?payment|paid in advance',
    'overdue': r'задолженн\w*|долг(?:а|и|ов|у|ом|е)?|просроч\w* оплат\w*|дебитор\w*|overdue|outstanding balance|accounts receivable',
    'offer': r'коммерческ\w* предложен\w*|квот\w*|котиров\w*|\bкп\b|quotation\w*|quote\w*|commercial offer|proposal\w*',
    'invoice': r'счет\w*|инвойс\w*|invoice\w*|billing',
    'customs': r'тамож\w*|брокер\w*|декларант\w*|декларирован\w*|тн вэд|customs|tariff code|hs code|declaration',
    'hazard': r'опасност\w*|опасн\w*|токсич\w*|предосторожност\w*|hazard\w*|toxic\w*|precaution\w*|danger\w*',
    'sds': r'паспорт\w* безопасност\w*|лист\w* безопасност\w*|safety data sheet|\bmsds\b|\bsds\b',
    'coa': r'сертификат\w* анализ\w*|паспорт\w* качеств\w*|certificate\w* of analysis|\bcoa\b|analytical certificate',
    'certificate': r'сертификат\w*|декларац\w* соответстви\w*|certificate\w*|certification',
    'specification': r'специфик\w*|техническ\w* характеристик\w*|техописан\w*|ттх|specification\w*|technical data sheet|technical characteristics|\btds\b',
    'documentation': r'документ\w*|паспор\w*|инструкц\w*|document\w*|manual\w*|instruction\w*',
    'approval': r'согласован\w*|утвержден\w*|разрешен\w*|approval|authoriz\w*|approv\w*',
    'rejection': r'отказ\w*|отклон\w*|неуспеш\w*|потерян\w*|reject\w*|refus\w*|lost sale',
}
_CONCEPT_PATTERNS = tuple((key, re.compile(r'(?<!\w)(?:' + pattern + r')(?!\w)', re.I))
                          for key, pattern in _CONCEPTS.items())

Vector = dict[str, int]


@dataclass(frozen=True)
class SearchIndex:
    title: Vector
    fragments: tuple[Vector, ...]


def _normalize(text: str) -> str:
    return unicodedata.normalize('NFKC', text).casefold().replace('ё', 'е').replace('–', '-').replace('—', '-')


def _stem(word: str) -> str:
    russian = bool(re.match(r'^[а-я]+$', word))
    english = bool(re.match(r'^[a-z]+$', word))
    endings = _RU_ENDINGS if russian else _EN_ENDINGS if english else ()
    for ending in endings:
        if word.endswith(ending) and len(word) - len(ending) >= 3:
            if english and ending == 'ies':
                return word[:-3] + 'y'
            return word[:-len(ending)]
    return word


def features(text: str) -> Vector:
    """Produce exact identifiers, lexical stems and domain concept dimensions."""
    normalized = _normalize(text)
    result: Counter[str] = Counter()
    identifiers = set(_CAS.findall(normalized))
    without_cas = _CAS.sub(' ', normalized)
    for token in _CODE.findall(without_cas):
        # A catalogue identifier is a mixed alphanumeric token or a sufficiently long pure number.
        if token.isdecimal() and len(token) >= 4:
            identifiers.add(token)
            result['n:' + token] += 1
        elif (len(token) >= 3 and any(c.isdigit() for c in token) and any(c.isalpha() for c in token)
              and not _MEASURE.fullmatch(token)):
            # A quantity attached to a unit is usually not an article number.
            identifiers.add(token)
    for identifier in identifiers:
        result['i:' + identifier] += 1
    # Do not stem components of CAS or embedded catalogue identifiers into unrelated dimensions.
    for word in _WORDS.findall(without_cas):
        if len(word) < 3 or word in _STOP or any(c.isdigit() for c in word):
            continue
        stem = _stem(word)
        if stem not in _STOP:
            result['w:' + stem] += 1
    for key, pattern in _CONCEPT_PATTERNS:
        if pattern.search(normalized):
            result['c:' + key] += 1
    return dict(result)


def build_index(title: str, fragments: Iterable[dict[str, str]]) -> SearchIndex:
    return SearchIndex(features(title), tuple(features(fragment['текст']) for fragment in fragments))


def encode_index(index: SearchIndex) -> bytes:
    """Compact the index before authenticated encryption performed by the document layer."""
    return zlib.compress(json.dumps([index.title, index.fragments], ensure_ascii=False,
                                    separators=(',', ':')).encode(), level=6)


def decode_index(data: bytes) -> SearchIndex:
    title, fragments = json.loads(zlib.decompress(data))
    return SearchIndex(title, tuple(fragments))


def _weighted(feature: str, count: int, idf: float) -> float:
    weight = 1.35 if feature.startswith('c:') else 1.0
    return weight * (1 + math.log(count)) * idf


def _exact(vector: Vector, identifiers: frozenset[str]) -> int:
    return len(identifiers.intersection(vector))


def _identifier_kind(feature: str) -> str:
    value = feature[2:]
    return 'cas' if _CAS.fullmatch(value) else 'number' if value.isdecimal() else 'article'


class SemanticRanker:
    """Corpus-local sparse semantic retrieval with a bounded distributional expansion.

    A query term's context is estimated from fragments where it occurs. Strong terms
    occurring together in at least two independent fragments provide extra dimensions.
    The corpus is always supplied after CRM permission checks, with no global index.
    """

    def __init__(self, question: str, indexes: Iterable[SearchIndex]):
        self.query = features(question)
        normalized = _normalize(question)
        # A year or other number is only a strict article constraint if the question explicitly names its role.
        for key in tuple(self.query):
            if key.startswith('i:') and key[2:].isdecimal() and not re.search(
                r'(?:артикул\w*|sku|код\s+товара|catalog(?:ue)?\s+number|product\s+code)\s*[:№#-]*\s*'
                + re.escape(key[2:]) + r'(?!\d)', normalized,
            ) and normalized.strip() != key[2:]:
                del self.query[key]
        self.identifiers = frozenset(key for key in self.query if key.startswith('i:'))
        self.identifier_kinds = {_identifier_kind(key) for key in self.identifiers}
        query_terms = set(self.query) - self.identifiers
        frequency: Counter[str] = Counter()
        contexts: Counter[str] = Counter()
        corpus_size = 0
        matching = 0
        for index in indexes:
            for vector in index.fragments:
                corpus_size += 1
                frequency.update(vector.keys())
                if query_terms.intersection(vector):
                    matching += 1
                    contexts.update(feature for feature in vector if feature not in self.query
                                    and not feature.startswith('i:'))
        self.idf = {key: 1 + math.log((corpus_size + 1) / (count + 1))
                    for key, count in frequency.items()}
        # Repeated local context indicates semantic association; high corpus frequency is penalized.
        # A term appearing with every unrelated fragment gains no expansion weight.
        associated = []
        if matching >= 2:
            for feature, support in contexts.items():
                if support < 2 or support * corpus_size <= frequency[feature] * matching:
                    continue
                association = support / math.sqrt(frequency[feature] * matching)
                if association >= 0.45:
                    associated.append((association, feature))
        associated.sort(key=lambda item: (-item[0], item[1]))
        self.weights = {feature: _weighted(feature, count, self.idf.get(feature, 1))
                        for feature, count in self.query.items() if not feature.startswith('i:')}
        for association, feature in associated[:12]:
            self.weights[feature] = 0.35 * association * self.idf.get(feature, 1)
        self.direct = query_terms
        self.query_norm = math.sqrt(sum(value ** 2 for value in self.weights.values()))

    def _similarity(self, vector: Vector) -> float:
        if not self.query_norm or not vector:
            return 0.0
        norm = 0.0
        dot = 0.0
        for feature, count in vector.items():
            if feature.startswith('i:'):
                continue
            weight = _weighted(feature, count, self.idf.get(feature, 1))
            norm += weight ** 2
            dot += weight * self.weights.get(feature, 0)
        return dot / (self.query_norm * math.sqrt(norm)) if norm else 0.0

    def scores(self, index: SearchIndex, *, strict: bool) -> list[float]:
        """Return one comparable score per fragment; titles guide routing at lower weight."""
        title_exact = _exact(index.title, self.identifiers)
        title_similarity = self._similarity(index.title)
        scores = []
        for vector in index.fragments:
            exact = _exact(vector, self.identifiers)
            if strict and self.identifiers and not exact:
                # A title can establish the subject, but a conflicting identifier in the fragment wins.
                conflict = any(key.startswith('i:') and _identifier_kind(key) in self.identifier_kinds
                               for key in vector)
                if not title_exact or conflict:
                    scores.append(0.0)
                    continue
            similarity = self._similarity(vector)
            # A related term alone is a weaker signal than directly matching a concept or stem.
            direct = bool(self.direct.intersection(vector))
            if not direct and similarity < 0.05:
                similarity = 0.0
            scores.append(4.0 * exact + 2.0 * title_exact + similarity + 0.12 * title_similarity)
        return scores
