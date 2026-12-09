#!/usr/bin/env python3
"""
Motor de coleta, filtragem de segurança editorial, curadoria e briefing com IA
do projeto O Chronographo (Fase 4).

Fluxo principal:
1. Carrega regras editoriais de `config.json`.
2. Lê `data/feed.json` existente para preservar histórico dentro da janela de retenção
   e reaproveitar resumos/traduções já processados pela IA (cache persistente).
3. Coleta feeds RSS dos 5 cadernos (incluindo `Nichos` em português com balanceamento
   por subtema: Relojoaria, Perfumaria e Moda Masculina) e das 5 consultas da Banca.
4. Aplica filtros rigorosos de qualidade e segurança editorial (URLs bloqueadas, +18,
   golpes/phishing, violência extrema/gore, loterias, tabloides, CJK e títulos opinativos).
5. Camada de IA (`google-genai`) com retry com backoff (10s, 20s) no modelo principal
   e cadeia de fallback: `gemini-3.5-flash-lite` -> `gemini-flash-latest`
   e extração robusta de JSON (`extract_json`):
   a) PRIORIDADE 1: Briefing Editorial + Epígrafe (até 24 notícias recentes em payload enxuto).
   b) PRIORIDADE 2: Até 20 matérias inéditas do feed em lotes de 10 com pausa entre chamadas.
6. Em falha extrema de todos os modelos, grava `ai_error` diagnóstico no `briefing.json`
   (nunca exibido na UI), imprime traceback completo no stdout e aciona fallback balanceado.
"""

from __future__ import annotations

import argparse
from difflib import SequenceMatcher
import hashlib
import html
import json
import logging
import os
import re
import sys
import time
import traceback
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from zoneinfo import ZoneInfo

import feedparser
import requests
from bs4 import BeautifulSoup
from dateutil import parser as date_parser

try:
    from google import genai
    from google.genai import types as genai_types
except ImportError:
    genai = None  # type: ignore[assignment]
    genai_types = None  # type: ignore[assignment]


# ---------------------------------------------------------------------------
# Constantes, modelos Gemini, epígrafes clássicas e logging
# ---------------------------------------------------------------------------

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_PATH = ROOT_DIR / "config.json"
FEED_OUTPUT_PATH = ROOT_DIR / "data" / "feed.json"
BRIEFING_OUTPUT_PATH = ROOT_DIR / "data" / "briefing.json"
EPIGRAPHS_PATH = ROOT_DIR / "data" / "epigraphs.json"

DEFAULT_AI_MODELS = [
    "gemini-3.5-flash-lite",
    "gemini-flash-latest",
]

DEPRECATED_AI_MODELS = {
    "gemini-2.5-flash-lite",
}

PRIMARY_MODEL_RETRY_DELAYS = (10, 20)  # até 3 tentativas no modelo principal (esperas de 10s e 20s)

CONTINUOUS_BRIEFING_WINDOWS: list[dict[str, Any]] = [
    {
        "slug": "manha",
        "label": "Edição da Manhã",
        "start_hour": 5,
        "end_hour": 10,
    },
    {
        "slug": "meio-dia",
        "label": "Edição do Meio-Dia",
        "start_hour": 11,
        "end_hour": 16,
    },
    {
        "slug": "noite",
        "label": "Edição da Noite",
        "start_hour": 17,
        "end_hour": 23,
    },
]

BROWSER_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": (
        "application/rss+xml, application/atom+xml, application/xml, "
        "text/xml;q=0.9, */*;q=0.8"
    ),
    "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
}

TRACKING_QUERY_PARAMS = {
    "fbclid",
    "gclid",
    "dclid",
    "msclkid",
    "mc_cid",
    "mc_eid",
    "ref",
    "ref_src",
    "ref_url",
    "cmpid",
    "oc",
    "yclid",
    "igshid",
    "_hsenc",
    "_hsmi",
    "si",
    "s",
    "at_medium",
    "at_campaign",
}

TRACKING_PARAM_PREFIXES = ("utm_", "gaa_", "ns_", "ito_")

HARD_BLOCKED_URL_PATTERNS = (
    "/perfume/",
    "/board/",
    "/adulto/",
    "/sexo/",
    "/erotico/",
    "/sensual/",
    "/apostas/",
    "/loterias/",
    "/policial/",
    "/crime/",
    "/entretenimento/",
    "/pop/",
    "/esportes/",
    "/lifestyle/",
    "/viagemegastronomia/",
    "/auto/",
    "/cultura-pop/",
    "/cinema/",
    "/tv/",
    "/jogos/",
    "/games/",
)

LEGACY_ORPHAN_SECTIONS = {
    "tech-ciencia",
    "tecnologia-ciencia",
}

CJK_REGEX = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")
OPINION_TITLE_REGEX = re.compile(
    r"(?:^[\s\"'“”‘’\[\(]*opiniao(?:\b|[:.\-|])|\bopiniao\s*[:.])",
    flags=re.IGNORECASE,
)

PRIORITY_BRIEFING_SECTIONS = [
    "politica-mundo",
    "economia-investimentos",
    "negocios-carreira",
    "tecnologia-inovacao",
    "ciencia-espaco",
]

MAX_SUMMARY_CHARS = 180
BRIEFING_SUMMARY_TRUNCATE = 160

PT_STOPWORDS = {
    "a", "o", "as", "os", "de", "da", "do", "das", "dos", "em", "no", "na",
    "nos", "nas", "para", "pra", "por", "com", "sem", "sobre", "apos", "entre",
    "que", "e", "ou", "um", "uma", "uns", "umas", "sao", "foi", "era", "tem",
    "mais", "menos", "ser", "vai", "vao", "pode", "podem", "como", "se", "ao",
    "aos", "pela", "pelo", "pelas", "pelos", "ate", "diz", "afirma", "aponta",
    "revela", "segundo", "nesta", "neste", "nessa", "nesse", "hoje", "ontem",
    "agora", "ja", "mas", "tambem", "contra", "durante", "antes", "depois",
    "novo", "nova", "novos", "novas", "brasil", "pais", "ano", "anos", "dia",
    "dias", "mundo", "sua", "seu", "suas", "seus", "ele", "ela", "eles", "elas",
    "esta", "este", "esse", "essa", "isso", "isto", "muito", "muita", "todo",
    "toda", "todos", "todas", "ainda", "onde", "quando", "quem", "qual",
}

GENERIC_LONG_TOKENS = {
    "governo", "mercado", "empresa", "empresas", "pessoas", "milhoes", "bilhoes",
    "maior", "menor", "primeira", "primeiro", "brasileiro", "brasileira",
    "brasileiros", "nacional", "mundial", "global", "anuncia", "anunciou",
    "mostra", "apresenta", "lancamento", "projeto", "entenda", "saiba",
    "conheca", "veja", "confira", "atual", "novas", "novos", "meses", "semana",
}

BRIEFING_SECTION_KICKERS = {
    "politica-mundo": "BRASÍLIA & POLÍTICA",
    "economia-investimentos": "ECONOMIA & MERCADOS",
    "negocios-carreira": "EMPRESAS & NEGÓCIOS",
    "tecnologia-inovacao": "TECNOLOGIA & INOVAÇÃO",
    "ciencia-espaco": "CIÊNCIA & ESPAÇO",
}

FALLBACK_EPIGRAPHS: list[dict[str, str]] = [
    {
        "text": "Não é que tenhamos pouco tempo; é que perdemos muito dele.",
        "author": "Sêneca",
    },
    {
        "text": "A felicidade da sua vida depende da qualidade dos seus pensamentos.",
        "author": "Marco Aurélio",
    },
    {
        "text": "A clareza é a boa-fé dos filósofos.",
        "author": "Vauvenargues",
    },
    {
        "text": "Saber de cor não é saber: é conservar o que se entregou à guarda da memória.",
        "author": "Michel de Montaigne",
    },
    {
        "text": "A pressa é inimiga da perfeição, mas a atenção é sua aliada silenciosa.",
        "author": "Baltasar Gracián",
    },
    {
        "text": "Não são as coisas que perturbam os homens, mas os juízos que fazem sobre elas.",
        "author": "Epicteto",
    },
    {
        "text": "O tempo é um tecido invisível em que se pode bordar tudo.",
        "author": "Machado de Assis",
    },
    {
        "text": "Para viajar basta existir; para compreender, basta observar com calma.",
        "author": "Fernando Pessoa",
    },
    {
        "text": "A excelência não é um ato, mas um hábito cultivado no silêncio dos dias.",
        "author": "Aristóteles",
    },
    {
        "text": "O essencial raramente faz ruído; é preciso serenidade para ouvi-lo.",
        "author": "Arthur Schopenhauer",
    },
]

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
    stream=sys.stdout,
)
logger = logging.getLogger("o_chronographo")


# ---------------------------------------------------------------------------
# Utilitários de fuso horário, texto, URLs, datas e extração robusta de JSON
# ---------------------------------------------------------------------------


def get_sao_paulo_tz(tz_name: str = "America/Sao_Paulo") -> timezone | ZoneInfo:
    """Retorna ZoneInfo para America/Sao_Paulo com fallback seguro para UTC-3."""
    try:
        return ZoneInfo(tz_name)
    except Exception:
        return timezone(timedelta(hours=-3), name=tz_name)


def now_brt(tz: timezone | ZoneInfo) -> datetime:
    """Retorna o timestamp atual com timezone de Brasília."""
    return datetime.now(tz=tz)


def strip_accents(text: str) -> str:
    """Remove acentos para comparações normalizadas de palavras-chave."""
    nfkd = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch))


def normalize_text_for_match(text: str) -> str:
    """Normaliza texto para lowercase sem acentos e com espaços colapsados."""
    cleaned = strip_accents(text.lower())
    return re.sub(r"\s+", " ", cleaned).strip()


def normalize_url(url: str) -> str:
    """Normaliza uma URL removendo fragmentos e parâmetros de tracking."""
    if not url:
        return ""

    raw = url.strip()
    try:
        parts = urlsplit(raw)
    except ValueError:
        return raw

    scheme = (parts.scheme or "https").lower()
    netloc = parts.netloc.lower()
    if netloc.endswith(":80") and scheme == "http":
        netloc = netloc[:-3]
    elif netloc.endswith(":443") and scheme == "https":
        netloc = netloc[:-4]

    path = re.sub(r"/{2,}", "/", parts.path)
    if path != "/" and path.endswith("/"):
        path = path.rstrip("/")

    filtered_query = [
        (k, v)
        for k, v in parse_qsl(parts.query, keep_blank_values=False)
        if k.lower() not in TRACKING_QUERY_PARAMS
        and not k.lower().startswith(TRACKING_PARAM_PREFIXES)
    ]
    filtered_query.sort(key=lambda pair: pair[0])
    query = urlencode(filtered_query, doseq=True)

    return urlunsplit((scheme, netloc, path, query, ""))


def extract_domain(url: str) -> str:
    """Extrai o domínio principal sem prefixo www."""
    if not url:
        return ""
    try:
        host = urlsplit(url).netloc.lower().split(":")[0]
    except ValueError:
        return ""
    if host.startswith("www."):
        host = host[4:]
    return host


def domain_matches(candidate_domain: str, excluded_domains: set[str]) -> bool:
    """Verifica se um domínio coincide com (ou é subdomínio de) algum domínio excluído."""
    if not candidate_domain:
        return False
    cand = candidate_domain.lower().removeprefix("www.")
    for excluded in excluded_domains:
        ex = excluded.lower().removeprefix("www.")
        if cand == ex or cand.endswith(f".{ex}"):
            return True
    return False


def make_item_id(normalized_url: str) -> str:
    """Gera um identificador curto e determinístico baseado na URL normalizada."""
    return hashlib.sha256(normalized_url.encode("utf-8")).hexdigest()[:16]


def clean_html(raw_html: str) -> str:
    """Remove tags HTML, scripts/styles, entidades e rodapés comuns de RSS."""
    if not raw_html:
        return ""

    soup = BeautifulSoup(raw_html, "html.parser")
    for tag in soup(["script", "style", "iframe", "noscript"]):
        tag.decompose()

    text = soup.get_text(separator=" ")
    text = html.unescape(text)
    text = re.sub(r"\s+", " ", text).strip()

    boilerplate_patterns = [
        r"\s*The post .+ appeared first on .+\.?$",
        r"\s*O post .+ apareceu primeiro em .+\.?$",
        r"\s*Leia mais em .+\.?$",
        r"\s*Continue lendo\.?$",
        r"\s*\[\.{3}\]$",
    ]
    for pattern in boilerplate_patterns:
        text = re.sub(pattern, "", text, flags=re.IGNORECASE).strip()

    return text


def enforce_max_length(text: str, max_chars: int = MAX_SUMMARY_CHARS) -> str:
    """Garante que o resumo respeite o limite máximo de caracteres sem cortar palavras."""
    cleaned = re.sub(r"\s+", " ", (text or "")).strip()
    if len(cleaned) <= max_chars:
        return cleaned

    truncated = cleaned[: max_chars - 1]
    last_sentence = max(truncated.rfind(". "), truncated.rfind("! "), truncated.rfind("? "))
    if last_sentence >= int(max_chars * 0.55):
        return truncated[: last_sentence + 1].strip()

    last_space = truncated.rfind(" ")
    if last_space >= int(max_chars * 0.5):
        truncated = truncated[:last_space]
    return truncated.rstrip(" ,;:-") + "…"


def extract_json(text: str) -> Any:
    """
    Extrai de forma robusta o primeiro objeto `{...}` ou array `[...]` JSON válido
    de uma resposta textual do modelo, removendo cercas markdown e texto auxiliar.
    """
    if not text or not isinstance(text, str):
        raise ValueError("Resposta vazia recebida do modelo.")

    cleaned = text.strip()
    # Remove cercas ```json ... ``` ou ``` ... ```
    fence_match = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", cleaned, flags=re.IGNORECASE)
    if fence_match:
        cleaned = fence_match.group(1).strip()

    # 1. Tentativa direta
    try:
        return json.loads(cleaned)
    except json.JSONDecodeError:
        pass

    # 2. Localiza primeiro '{' ou '[' e decodifica com JSONDecoder().raw_decode
    decoder = json.JSONDecoder()
    candidates = [idx for idx in (cleaned.find("{"), cleaned.find("[")) if idx != -1]
    candidates.sort()

    for start_idx in candidates:
        pos = start_idx
        while pos < len(cleaned):
            try:
                obj, _end = decoder.raw_decode(cleaned, pos)
                return obj
            except json.JSONDecodeError:
                next_obj = cleaned.find("{", pos + 1)
                next_arr = cleaned.find("[", pos + 1)
                next_positions = [p for p in (next_obj, next_arr) if p != -1]
                if not next_positions:
                    break
                pos = min(next_positions)

    raise ValueError(f"Não foi possível extrair JSON válido da resposta: {cleaned[:240]}")


def parse_entry_datetime(entry: Any, tz: timezone | ZoneInfo, fallback_now: datetime) -> datetime:
    """Extrai e normaliza a data de publicação de uma entrada RSS para America/Sao_Paulo."""
    dt: datetime | None = None

    for field in ("published_parsed", "updated_parsed", "created_parsed"):
        parsed_struct = entry.get(field)
        if parsed_struct:
            try:
                dt = datetime(*parsed_struct[:6], tzinfo=timezone.utc).astimezone(tz)
                break
            except (TypeError, ValueError):
                continue

    if dt is None:
        for field in ("published", "updated", "created", "pubDate"):
            raw_date = entry.get(field)
            if raw_date and isinstance(raw_date, str):
                try:
                    parsed = date_parser.parse(raw_date)
                    if parsed.tzinfo is None:
                        parsed = parsed.replace(tzinfo=tz)
                    dt = parsed.astimezone(tz)
                    break
                except (ValueError, TypeError, OverflowError):
                    continue

    if dt is None:
        return fallback_now

    if dt > fallback_now + timedelta(minutes=5):
        return fallback_now

    return dt


def parse_iso_datetime(iso_str: str | None, tz: timezone | ZoneInfo) -> datetime | None:
    """Converte string ISO 8601 salva em JSON de volta para datetime com timezone."""
    if not iso_str:
        return None
    try:
        dt = date_parser.isoparse(iso_str)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=tz)
        return dt.astimezone(tz)
    except (ValueError, TypeError):
        return None


# ---------------------------------------------------------------------------
# Filtros editoriais de qualidade e segurança
# ---------------------------------------------------------------------------


def has_cjk_characters(text: str) -> bool:
    """Retorna True se o texto contiver caracteres CJK (chinês, japonês ou coreano)."""
    return bool(text and CJK_REGEX.search(text))


def is_opinion_title(title: str) -> bool:
    """Bloqueia colunas e textos opinativos identificados no título."""
    if not title:
        return False
    normalized = strip_accents(title.lower())
    return bool(OPINION_TITLE_REGEX.search(normalized))


def is_blocked_url(raw_url: str, normalized_url: str, blocked_patterns: list[str]) -> bool:
    """Retorna True se a URL contiver padrão bloqueado (opinião, adulto, apostas, policial, etc.)."""
    urls_to_check = (raw_url.lower(), normalized_url.lower())
    all_patterns = list(blocked_patterns) + list(HARD_BLOCKED_URL_PATTERNS)
    for pattern in all_patterns:
        pat = pattern.lower().strip()
        if not pat:
            continue
        if any(pat in u for u in urls_to_check):
            return True
    return False


def compile_keyword_patterns(keywords: list[str]) -> list[re.Pattern[str]]:
    """
    Compila regexes insensíveis a caixa/acento para filtros de segurança e boost.
    Trata corretamente espaços finais ('concurso ', 'página '), pontuação ('opinião:')
    e símbolos iniciais ('+18').
    """
    compiled: list[re.Pattern[str]] = []
    for kw in keywords:
        if not kw:
            continue
        has_trailing_space = kw.endswith(" ")
        norm = normalize_text_for_match(kw)
        if not norm:
            continue
        escaped = re.escape(norm)

        if not norm[0].isalnum():
            # Símbolos como "+18" exigem não ser precedido/seguido por dígito
            pattern = rf"(?<!\d){escaped}(?!\d)"
        elif has_trailing_space:
            pattern = rf"(?<!\w){escaped}\s"
        elif len(norm) <= 3 and norm.isalnum():
            pattern = rf"(?<!\w){escaped}(?:\d*(?!\w))"
        else:
            pattern = rf"(?<!\w){escaped}"
        compiled.append(re.compile(pattern, flags=re.IGNORECASE))
    return compiled


def matches_any_pattern(text: str, patterns: list[re.Pattern[str]]) -> bool:
    """Verifica se o texto normalizado casa com alguma das regexes compiladas."""
    if not text or not patterns:
        return False
    normalized = normalize_text_for_match(text)
    return any(p.search(normalized) for p in patterns)


def should_discard_item(
    raw_url: str,
    normalized_url: str,
    title: str,
    summary_raw: str,
    blocked_url_patterns: list[str],
    blocked_kw_patterns: list[re.Pattern[str]],
    source_domain: str = "",
) -> bool:
    """Aplica todos os critérios de segurança e qualidade editorial sobre uma matéria."""
    if is_blocked_url(raw_url, normalized_url, blocked_url_patterns):
        return True
    if source_domain and is_blocked_url(source_domain, source_domain, blocked_url_patterns):
        return True
    if is_opinion_title(title):
        return True
    combined_text = f"{title} {summary_raw}"
    if has_cjk_characters(combined_text):
        return True
    if matches_any_pattern(combined_text, blocked_kw_patterns):
        return True
    return False


# ---------------------------------------------------------------------------
# Leitura e escrita de JSON
# ---------------------------------------------------------------------------


def load_json_file(path: Path, default: dict[str, Any]) -> dict[str, Any]:
    """Carrega um arquivo JSON com fallback seguro caso não exista ou esteja corrompido."""
    if not path.exists():
        return default
    try:
        with path.open("r", encoding="utf-8") as fp:
            data = json.load(fp)
            return data if isinstance(data, dict) else default
    except Exception as exc:
        logger.warning("Não foi possível ler %s (%s). Usando estrutura vazia.", path, exc)
        return default


def save_json_file(path: Path, data: dict[str, Any]) -> None:
    """Grava JSON formatado (UTF-8, legível) garantindo criação do diretório pai."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fp:
        json.dump(data, fp, ensure_ascii=False, indent=2)
        fp.write("\n")


# ---------------------------------------------------------------------------
# Coleta de feeds RSS
# ---------------------------------------------------------------------------


def fetch_rss_feed(
    session: requests.Session,
    url: str,
    source_label: str,
    timeout_seconds: int,
) -> feedparser.FeedParserDict | None:
    """Baixa e interpreta um feed RSS com timeout e resiliência a falhas."""
    try:
        response = session.get(url, timeout=timeout_seconds)
        response.raise_for_status()
        parsed = feedparser.parse(response.content)

        if parsed.bozo and not parsed.entries:
            logger.warning(
                "Feed malformado ou vazio em '%s' (%s): %s",
                source_label,
                url,
                getattr(parsed, "bozo_exception", "erro desconhecido"),
            )
            return None

        return parsed
    except requests.Timeout:
        logger.warning("Timeout (%ss) ao buscar feed '%s' (%s).", timeout_seconds, source_label, url)
    except requests.RequestException as exc:
        logger.warning("Erro HTTP/rede ao buscar feed '%s' (%s): %s", source_label, url, exc)
    except Exception as exc:
        logger.warning("Erro inesperado ao processar feed '%s' (%s): %s", source_label, url, exc)
    return None


def extract_entry_metadata(
    entry: Any,
    feed_url: str,
    default_source_name: str,
    default_source_domain: str,
) -> tuple[str, str, str, str, str]:
    """Extrai (raw_url, title, summary_raw, source_name, source_domain) de uma entrada RSS."""
    raw_url = (entry.get("link") or "").strip()
    raw_title = clean_html(entry.get("title") or "")

    raw_summary_html = entry.get("summary") or entry.get("description") or ""
    if not raw_summary_html and entry.get("content"):
        first_content = entry["content"][0]
        if isinstance(first_content, dict):
            raw_summary_html = first_content.get("value") or ""
    summary_raw = clean_html(raw_summary_html)

    source_name = default_source_name
    source_domain = default_source_domain

    is_google_news = "news.google.com" in feed_url.lower()
    if is_google_news:
        entry_source = entry.get("source")
        if isinstance(entry_source, dict):
            gn_source_title = clean_html(entry_source.get("title") or "")
            gn_source_href = (entry_source.get("href") or "").strip()
            if gn_source_title:
                source_name = gn_source_title
            if gn_source_href:
                extracted = extract_domain(gn_source_href)
                if extracted:
                    source_domain = extracted

        if source_name and raw_title.endswith(f" - {source_name}"):
            raw_title = raw_title[: -(len(source_name) + 3)].strip()
        elif " - " in raw_title and (not default_source_name or not source_domain):
            parts = raw_title.rsplit(" - ", 1)
            if len(parts[1]) <= 45:
                raw_title = parts[0].strip()
                if not source_name or source_name == default_source_name:
                    source_name = parts[1].strip()

        norm_title = normalize_text_for_match(raw_title)
        norm_summary = normalize_text_for_match(summary_raw)
        norm_source = normalize_text_for_match(source_name)
        if (
            not norm_summary
            or norm_summary == norm_title
            or norm_summary == f"{norm_title} {norm_source}".strip()
            or (
                norm_title
                and norm_summary.startswith(norm_title)
                and len(norm_summary) - len(norm_title) <= len(norm_source) + 8
            )
        ):
            summary_raw = ""
    else:
        if not source_domain and raw_url:
            source_domain = extract_domain(raw_url)

    return raw_url, raw_title, summary_raw, source_name, source_domain


# ---------------------------------------------------------------------------
# Camada de IA (google-genai) com Cadeia de Fallback de Modelos Gratuitos
# ---------------------------------------------------------------------------


def print_ai_error(context: str, exc: Exception) -> None:
    """Imprime erro detalhado e traceback completo no stdout para diagnóstico no Actions."""
    print(f"\n[ERRO GEMINI API - {context}] {type(exc).__name__}: {exc}", flush=True)
    print(traceback.format_exc(), flush=True)


def get_ai_model_chain(config: dict[str, Any]) -> list[str]:
    """
    Retorna a cadeia ordenada de modelos Gemini ativos para fallback automático,
    descartando modelos obsoletos que retornam 404 (`gemini-2.5-flash-lite`).
    """
    settings = config.get("settings", {})
    configured = settings.get("ai_models")
    if isinstance(configured, list) and configured:
        models = [
            str(m).strip()
            for m in configured
            if str(m).strip() and str(m).strip() not in DEPRECATED_AI_MODELS
        ]
        if models:
            return models
    return list(DEFAULT_AI_MODELS)


def is_transient_ai_error(exc: Exception) -> bool:
    """Identifica erros temporários elegíveis para retry (503, 429 ou timeout de rede)."""
    if isinstance(exc, (TimeoutError, requests.Timeout, ConnectionError)):
        return True
    err_repr = f"{type(exc).__name__} {exc}".lower()
    transient_markers = (
        "503",
        "serviceunavailable",
        "service unavailable",
        "unavailable",
        "429",
        "resource_exhausted",
        "too many requests",
        "timeout",
        "timed out",
        "deadline exceeded",
        "504",
    )
    return any(marker in err_repr for marker in transient_markers)


def init_gemini_client() -> tuple[Any | None, str | None]:
    """
    Inicializa o cliente `google-genai` validando `GEMINI_API_KEY` com `.strip()`.
    Retorna `(client, error_reason)`.
    """
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        msg = "GEMINI_API_KEY não configurada ou vazia."
        logger.info("%s Rodando em modo fallback gracioso.", msg)
        return None, msg
    if genai is None or genai_types is None:
        msg = "Biblioteca google-genai não instalada."
        logger.warning("%s Rodando em modo fallback gracioso.", msg)
        return None, msg

    try:
        client = genai.Client(api_key=api_key)
        logger.info("Cliente Gemini inicializado com sucesso (google-genai).")
        return client, None
    except Exception as exc:
        print_ai_error("init_gemini_client", exc)
        return None, f"init_gemini_client: {type(exc).__name__}: {exc}"


def generate_json_with_fallback(
    client: Any,
    models: list[str],
    prompt: str,
    temperature: float,
    context_label: str,
) -> tuple[Any, str]:
    """
    Executa geração JSON tentando em ordem `["gemini-3.5-flash-lite", "gemini-flash-latest"]`.
    No modelo principal (`idx == 0`), realiza até 3 tentativas com backoff (10s e 20s) em
    caso de erro temporário (503 ServiceUnavailable, 429 ou timeout de rede) antes de
    passar ao modelo reserva ou ao fallback.
    """
    errors: list[str] = []

    for idx, model_name in enumerate(models):
        is_primary = idx == 0
        max_attempts = (1 + len(PRIMARY_MODEL_RETRY_DELAYS)) if is_primary else 1

        for attempt in range(1, max_attempts + 1):
            try:
                logger.info(
                    "[%s] Chamando modelo '%s' (tentativa %d/%d)...",
                    context_label,
                    model_name,
                    attempt,
                    max_attempts,
                )
                response = client.models.generate_content(
                    model=model_name,
                    contents=prompt,
                    config=genai_types.GenerateContentConfig(
                        response_mime_type="application/json",
                        temperature=temperature,
                    ),
                )
                raw_text = getattr(response, "text", None) or ""
                parsed = extract_json(raw_text)
                logger.info(
                    "[%s] Sucesso com modelo '%s' (tentativa %d/%d).",
                    context_label,
                    model_name,
                    attempt,
                    max_attempts,
                )
                return parsed, model_name
            except Exception as exc:
                err_str = f"{model_name} (t{attempt}): {type(exc).__name__}: {str(exc)[:220]}"
                errors.append(err_str)
                print_ai_error(f"{context_label} ({model_name} tentativa {attempt}/{max_attempts})", exc)

                should_retry_primary = (
                    is_primary
                    and attempt < max_attempts
                    and is_transient_ai_error(exc)
                )
                if should_retry_primary:
                    wait_seconds = PRIMARY_MODEL_RETRY_DELAYS[attempt - 1]
                    logger.warning(
                        "[%s] Erro temporário em '%s'. Aguardando %ds antes da tentativa %d/%d...",
                        context_label,
                        model_name,
                        wait_seconds,
                        attempt + 1,
                        max_attempts,
                    )
                    time.sleep(wait_seconds)
                    continue
                break

    raise RuntimeError(" | ".join(errors))


def build_fallback_summary(item: dict[str, Any]) -> str:
    """Gera resumo limpo de fallback a partir do RSS quando a IA não processou o item."""
    summary_raw = (item.get("summary_raw") or "").strip()
    if summary_raw:
        return enforce_max_length(summary_raw, MAX_SUMMARY_CHARS)
    return enforce_max_length(item.get("title_pt") or item.get("title") or "", MAX_SUMMARY_CHARS)


def apply_fallback_to_items(items: list[dict[str, Any]]) -> None:
    """Preenche campos de resumo/título em modo fallback para itens sem processamento de IA."""
    for item in items:
        if not item.get("title_pt"):
            item["title_pt"] = item["title"]
        if not item.get("summary_pt"):
            item["summary_pt"] = build_fallback_summary(item)
        item["ai_processed"] = bool(item.get("ai_processed", False))


def load_epigraphs() -> list[dict[str, str]]:
    """Carrega o acervo curado de epígrafes em `data/epigraphs.json` com fallback seguro."""
    if EPIGRAPHS_PATH.exists():
        try:
            with EPIGRAPHS_PATH.open("r", encoding="utf-8") as fp:
                raw = json.load(fp)
            if isinstance(raw, list):
                valid = [
                    {
                        "text": str(item["text"]).strip().strip("“”\"'"),
                        "author": str(item["author"]).strip(),
                    }
                    for item in raw
                    if isinstance(item, dict)
                    and str(item.get("text") or "").strip()
                    and str(item.get("author") or "").strip()
                ]
                if valid:
                    return valid
        except Exception as exc:
            logger.warning("Falha ao ler %s (%s). Usando epígrafes de fallback.", EPIGRAPHS_PATH, exc)
    return [dict(item) for item in FALLBACK_EPIGRAPHS]


def select_daily_epigraph(now: datetime) -> dict[str, str]:
    """
    Seleciona exatamente 1 epígrafe por dia do calendário em `America/Sao_Paulo`,
    garantindo a mesma Frase do Dia nas edições da Manhã, Meio-Dia e Noite e
    passando mais de 2 meses sem repetições sequenciais.
    """
    epigraphs = load_epigraphs()
    day_index = now.year * 366 + now.timetuple().tm_yday
    return dict(epigraphs[day_index % len(epigraphs)])


# ---------------------------------------------------------------------------
# PRIORIDADE 1 DA IA: Briefing Editorial + Epígrafe (payload leve <= 24 itens)
# ---------------------------------------------------------------------------


def resolve_briefing_window(
    now: datetime,
    windows: list[dict[str, Any]] | None = None,
    force_briefing: bool = False,
) -> dict[str, Any] | None:
    """
    Janelas contínuas de edição em Brasília (alinhadas ao cron-job.org):
    - Manhã: 05h00–10h59
    - Meio-Dia: 11h00–16h59
    - Noite: 17h00–23h59
    """
    effective_windows = windows if windows else CONTINUOUS_BRIEFING_WINDOWS
    hour = now.hour
    for window in effective_windows:
        if int(window["start_hour"]) <= hour <= int(window["end_hour"]):
            return window

    if not force_briefing:
        return None

    by_slug = {w["slug"]: w for w in effective_windows}
    if hour < 11 and "manha" in by_slug:
        return by_slug["manha"]
    if hour < 17 and "meio-dia" in by_slug:
        return by_slug["meio-dia"]
    if "noite" in by_slug:
        return by_slug["noite"]
    return effective_windows[0] if effective_windows else None


def collect_briefing_candidates(
    sections_list: list[dict[str, Any]],
    now: datetime,
    tz: timezone | ZoneInfo,
    lookback_hours: int,
    candidate_limit: int = 24,
) -> list[dict[str, Any]]:
    """
    Seleciona até `candidate_limit` (padrão: 24) notícias mais recentes das últimas
    `lookback_hours` (18h), balanceadas entre os 4 cadernos principais.
    """
    cutoff = now - timedelta(hours=lookback_hours)
    section_titles = {s["id"]: s["title"] for s in sections_list}

    by_sec: dict[str, list[dict[str, Any]]] = {sid: [] for sid in PRIORITY_BRIEFING_SECTIONS}
    for section in sections_list:
        sid = section["id"]
        if sid not in by_sec:
            continue
        for item in section.get("items", []):
            pub_dt = parse_iso_datetime(item.get("published_at"), tz)
            if pub_dt is None or pub_dt < cutoff:
                continue
            by_sec[sid].append({**item, "_section_title": section_titles.get(sid, sid)})

    # Dentro de cada caderno, prioriza recência (mais recente primeiro)
    for sid in PRIORITY_BRIEFING_SECTIONS:
        by_sec[sid].sort(key=lambda it: it.get("published_at") or "", reverse=True)

    candidates: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    round_idx = 0
    while len(candidates) < candidate_limit:
        added_this_round = False
        for sid in PRIORITY_BRIEFING_SECTIONS:
            bucket = by_sec[sid]
            if round_idx < len(bucket):
                cand = bucket[round_idx]
                if cand["id"] not in seen_ids:
                    candidates.append(cand)
                    seen_ids.add(cand["id"])
                    added_this_round = True
                    if len(candidates) >= candidate_limit:
                        break
        if not added_this_round:
            break
        round_idx += 1

    return candidates


def build_fallback_briefing(
    edition_id: str,
    edition_label: str,
    now: datetime,
    candidates: list[dict[str, Any]],
    max_items: int = 6,
    ai_error: str | None = None,
) -> dict[str, Any]:
    """
    Fallback estruturado no formato Correspondente (`sections`): agrupa até 6 notícias
    recentes pelos cadernos principais em blocos narrativos coerentes.
    """
    ordered = sorted(candidates, key=lambda it: it.get("published_at") or "", reverse=True)
    grouped: dict[str, list[dict[str, Any]]] = {}
    total_picked = 0

    for item in ordered:
        sid = item.get("section_id", "")
        if sid not in PRIORITY_BRIEFING_SECTIONS:
            continue
        bucket = grouped.setdefault(sid, [])
        if len(bucket) >= 2:
            continue
        bucket.append(item)
        total_picked += 1
        if total_picked >= max_items:
            break

    sections_payload: list[dict[str, Any]] = []
    lead_highlights: list[str] = []

    for sid in PRIORITY_BRIEFING_SECTIONS:
        bucket = grouped.get(sid)
        if not bucket:
            continue

        lead_item = bucket[0]
        lead_title = (lead_item.get("title_pt") or lead_item.get("title") or "").strip()
        if lead_title and len(lead_highlights) < 2:
            lead_highlights.append(lead_title)

        sentences: list[str] = []
        sources: list[dict[str, str]] = []
        seen_urls: set[str] = set()
        seen_source_names: set[str] = set()

        for it in bucket:
            t = (it.get("title_pt") or it.get("title") or "").strip().rstrip(".")
            s = (it.get("summary_pt") or it.get("summary_raw") or "").strip()
            if s and normalize_text_for_match(s) != normalize_text_for_match(t):
                sentence = s if s.endswith((".", "!", "?", "…")) else f"{s}."
                sentences.append(sentence)
            elif t:
                sentences.append(f"{t}.")

            src_name = it.get("source", "Fonte")
            src_url = it.get("url", "")
            if src_url and src_url not in seen_urls and src_name.lower() not in seen_source_names:
                sources.append({"name": src_name, "url": src_url})
                seen_urls.add(src_url)
                seen_source_names.add(src_name.lower())

        sections_payload.append(
            {
                "kicker": BRIEFING_SECTION_KICKERS.get(sid, "NO RADAR"),
                "headline": lead_title,
                "body": " ".join(sentences),
                "sources": sources,
            }
        )

    if len(lead_highlights) >= 2:
        concrete_lead = (
            f"{lead_highlights[0]} e {lead_highlights[1].lower() if lead_highlights[1][:1].isupper() and not lead_highlights[1][:2].isupper() else lead_highlights[1]} "
            f"puxam os destaques desta {edition_label}."
        )
    elif lead_highlights:
        concrete_lead = f"{lead_highlights[0]} abre os destaques desta {edition_label}."
    else:
        concrete_lead = f"Principais fatos reunidos para a {edition_label}."

    payload: dict[str, Any] = {
        "edition_id": edition_id,
        "edition_label": edition_label,
        "edition_date": now.strftime("%Y-%m-%d"),
        "updated_at": now.isoformat(timespec="seconds"),
        "ai_generated": False,
        "lead": concrete_lead,
        "epigraph": select_daily_epigraph(now),
        "sections": sections_payload,
    }
    if ai_error:
        payload["ai_error"] = ai_error[:400]
    return payload


def maybe_generate_briefing(
    client: Any | None,
    init_error: str | None,
    models: list[str],
    sections_list: list[dict[str, Any]],
    config: dict[str, Any],
    now: datetime,
    tz: timezone | ZoneInfo,
    force_briefing: bool,
    dry_run: bool,
) -> bool:
    """
    Executa como PRIORIDADE 1 da IA: gera `data/briefing.json` em formato
    Despacho de Correspondente (`sections` narrativos + `lead` concreto + `epigraph`).
    """
    settings = config.get("settings", {})
    windows = CONTINUOUS_BRIEFING_WINDOWS
    lookback_hours = int(settings.get("briefing_lookback_hours", 18))
    candidate_limit = int(settings.get("briefing_candidate_limit", 24))

    window = resolve_briefing_window(now, windows, force_briefing)
    if window is None:
        logger.info(
            "Briefing: horário em Brasília (%s) fora das janelas contínuas (05h-10h59, 11h-16h59, 17h-23h59).",
            now.strftime("%H:%M"),
        )
        return False

    edition_date = now.strftime("%Y-%m-%d")
    edition_id = f"{edition_date}-{window['slug']}"
    edition_label = window["label"]

    existing = load_json_file(BRIEFING_OUTPUT_PATH, default={})
    same_edition = existing.get("edition_id") == edition_id
    existing_has_ai = bool(existing.get("ai_generated", False))
    existing_has_sections = isinstance(existing.get("sections"), list) and len(existing["sections"]) > 0

    if same_edition and existing_has_ai and existing_has_sections and not force_briefing:
        logger.info("Briefing: '%s' (%s) já foi gerado com IA (formato correspondente) hoje. Pulando.", edition_label, edition_id)
        return False

    if same_edition and not existing_has_ai and existing_has_sections and client is None and not force_briefing:
        logger.info("Briefing: '%s' (%s) já existe em fallback e sem GEMINI_API_KEY. Pulando.", edition_label, edition_id)
        return False

    candidates = collect_briefing_candidates(
        sections_list=sections_list,
        now=now,
        tz=tz,
        lookback_hours=lookback_hours,
        candidate_limit=candidate_limit,
    )
    if not candidates:
        logger.warning("Briefing: nenhuma matéria encontrada nas últimas %dh.", lookback_hours)
        return False

    daily_epigraph = select_daily_epigraph(now)

    briefing_payload: dict[str, Any] | None = None
    ai_error_summary: str | None = init_error
    called_gemini = False

    if client is not None:
        called_gemini = True
        logger.info(
            "[Prioridade 1 IA] Gerando despacho '%s' (%s) com %d candidatos das últimas %dh (modelos: %s).",
            edition_label,
            edition_id,
            len(candidates),
            lookback_hours,
            ", ".join(models),
        )
        candidate_map = {item["id"]: item for item in candidates}
        url_to_candidate = {item["url"]: item for item in candidates}

        prompt_items = [
            {
                "id": item["id"],
                "title": item.get("title_pt") or item.get("title", ""),
                "summary": enforce_max_length(
                    item.get("summary_pt") or item.get("summary_raw") or "",
                    BRIEFING_SUMMARY_TRUNCATE,
                ),
                "source": item.get("source", ""),
                "category": item.get("_section_title", ""),
                "url": item.get("url", ""),
            }
            for item in candidates
        ]

        prompt = (
            f"Você é o correspondente sênior do jornal digital 'O Chronographo', redigindo a {edition_label} ({edition_date}) "
            "para um leitor inteligente que tem apenas 2 minutos (estilo The Economist Espresso / Nexo).\n"
            f"A partir das {len(prompt_items)} notícias das últimas {lookback_hours} horas abaixo, escreva um Despacho de Correspondente.\n\n"
            "Regras editoriais inegociáveis:\n"
            "1. SEGURANÇA EDITORIAL: JAMAIS inclua notícias de conteúdo adulto (+18), golpes/phishing, violência gráfica/gore, "
            "sensacionalismo policial, entretenimento/cultura pop, esportes, loterias ou fofocas.\n"
            "2. TOM: linguagem concreta, clara, analítica, direta, zero jargão burocrático e ZERO viés político.\n"
            "3. `lead` (abertura): 1 a 2 frases CONCRETAS citando nominalmente os 2 ou 3 fatos reais que puxam esta edição "
            "(ex.: 'O avanço do PL das Big Techs na Câmara, o acordo de rastreamento de emendas no STF e a mudança na estrutura "
            "da Polícia Federal concentram as atenções desta noite.'). "
            "ESTRITAMENTE PROIBIDO usar abstrações genéricas como 'marcam o cenário institucional', 'movimentações estruturais', "
            "'cenário dinâmico', 'confira os destaques' ou 'mergulhe em'.\n"
            "4. `sections`: produza de 3 a 4 blocos temáticos coerentes "
            "(ex.: 'BRASÍLIA & POLÍTICA', 'ECONOMIA & MERCADOS', 'TECNOLOGIA & CIÊNCIA', 'NEGÓCIOS & RADAR').\n"
            "   Cada bloco deve conter:\n"
            "   - `kicker`: rótulo temático curto em CAIXA-ALTA.\n"
            "   - `headline`: título curto e jornalístico de 1 linha resumindo o fato principal do bloco.\n"
            "   - `body`: parágrafo CONCISO de 3 a 4 frases objetivas (entre 55 e 80 palavras NO MÁXIMO).\n"
            "   - SEPARAÇÃO CLARA DE FATOS (CRÍTICO): É PROIBIDO fundir dois assuntos distintos na mesma frase como se tivessem "
            "relação de causa e efeito. Se um bloco cobrir 2 notícias do mesmo tema, dedique as 2 primeiras frases ao fato principal "
            "e introduza o segundo fato com uma quebra de transição clara ('Em outra frente, ...', 'No exterior, ...', 'Paralelamente, ...'), "
            "OU foque o bloco apenas no fato principal mais denso.\n"
            "   - `source_ids`: array com os IDs exatos das notícias de entrada efetivamente usadas naquele bloco.\n"
            "5. NÃO gere epígrafe nem frase do dia (ela é inserida automaticamente pelo sistema).\n"
            "6. Retorne APENAS JSON válido no formato:\n"
            '{"lead": "...", "sections": [{"kicker": "...", "headline": "...", "body": "...", "source_ids": ["..."]}]}\n\n'
            f"Notícias candidatas:\n{json.dumps(prompt_items, ensure_ascii=False)}"
        )

        try:
            parsed, used_model = generate_json_with_fallback(
                client=client,
                models=models,
                prompt=prompt,
                temperature=0.25,
                context_label="Briefing Correspondente",
            )
            raw_sections = parsed.get("sections") if isinstance(parsed, dict) else None
            if not isinstance(raw_sections, list) or not raw_sections:
                raise ValueError("Resposta de briefing da IA sem lista `sections` válida.")

            validated_sections: list[dict[str, Any]] = []
            for entry in raw_sections[:4]:
                if not isinstance(entry, dict):
                    continue
                kicker = str(entry.get("kicker") or "NEGÓCIOS & RADAR").strip().upper()
                headline = str(entry.get("headline") or "").strip()
                body = str(entry.get("body") or "").strip()

                sources: list[dict[str, str]] = []
                seen_urls: set[str] = set()
                seen_names: set[str] = set()

                source_ids = entry.get("source_ids") or []
                if isinstance(source_ids, list):
                    for sid in source_ids:
                        src_item = candidate_map.get(str(sid))
                        if not src_item:
                            continue
                        u = src_item["url"]
                        name = src_item.get("source", "Fonte")
                        if u not in seen_urls and name.lower() not in seen_names:
                            sources.append({"name": name, "url": u})
                            seen_urls.add(u)
                            seen_names.add(name.lower())

                if not sources and isinstance(entry.get("sources"), list):
                    for src_obj in entry["sources"]:
                        if not isinstance(src_obj, dict):
                            continue
                        norm_u = normalize_url(str(src_obj.get("url") or ""))
                        matched = url_to_candidate.get(norm_u)
                        if matched and matched["url"] not in seen_urls:
                            name = matched.get("source") or str(src_obj.get("name") or "Fonte")
                            if name.lower() not in seen_names:
                                sources.append({"name": name, "url": matched["url"]})
                                seen_urls.add(matched["url"])
                                seen_names.add(name.lower())

                if headline and body and sources:
                    validated_sections.append(
                        {
                            "kicker": kicker,
                            "headline": headline,
                            "body": body,
                            "sources": sources,
                        }
                    )

            if validated_sections:
                briefing_payload = {
                    "edition_id": edition_id,
                    "edition_label": edition_label,
                    "edition_date": edition_date,
                    "updated_at": now.isoformat(timespec="seconds"),
                    "ai_generated": True,
                    "ai_model": used_model,
                    "lead": str(parsed.get("lead") or "").strip(),
                    "epigraph": daily_epigraph,
                    "sections": validated_sections,
                }
            else:
                raise ValueError("Briefing da IA não retornou blocos `sections` com fontes válidas.")
        except Exception as exc:
            ai_error_summary = f"{type(exc).__name__}: {exc}"
            print_ai_error("Briefing Correspondente (todos os modelos)", exc)

    if briefing_payload is None:
        briefing_payload = build_fallback_briefing(
            edition_id=edition_id,
            edition_label=edition_label,
            now=now,
            candidates=candidates,
            max_items=7,
            ai_error=ai_error_summary,
        )

    if dry_run:
        logger.info(
            "[DRY-RUN] Briefing '%s' montado com %d blocos narrativos (ai_generated=%s).",
            edition_label,
            len(briefing_payload["sections"]),
            briefing_payload["ai_generated"],
        )
    else:
        save_json_file(BRIEFING_OUTPUT_PATH, briefing_payload)
        logger.info(
            "Briefing salvo em %s (%s, %d blocos narrativos, ai_generated=%s).",
            BRIEFING_OUTPUT_PATH,
            edition_label,
            len(briefing_payload["sections"]),
            briefing_payload["ai_generated"],
        )

    return called_gemini


# ---------------------------------------------------------------------------
# PRIORIDADE 2 DA IA: Resumo/Tradução de até 20 itens inéditos do feed
# ---------------------------------------------------------------------------


def select_items_for_ai_enrichment(
    all_items: list[dict[str, Any]],
    max_items_per_run: int,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Seleciona até `max_items_per_run` (20) matérias inéditas priorizando EN e recência."""
    pending = [
        item
        for item in all_items
        if not (item.get("ai_processed") and item.get("summary_pt"))
    ]

    unique_pending: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for item in pending:
        if item["id"] not in seen_ids:
            unique_pending.append(item)
            seen_ids.add(item["id"])

    unique_pending.sort(key=lambda it: it.get("published_at") or "", reverse=True)
    unique_pending.sort(key=lambda it: 0 if it.get("lang") == "en" else 1)

    return unique_pending[:max_items_per_run], unique_pending[max_items_per_run:]


def enrich_new_items_with_ai(
    client: Any,
    models: list[str],
    items_to_process: list[dict[str, Any]],
    batch_size: int = 10,
    batch_delay_seconds: int = 4,
    initial_delay: bool = False,
) -> int:
    """Resume/traduz até 20 matérias inéditas em lotes de 10 usando a cadeia de fallback de modelos."""
    if not items_to_process:
        logger.info("Cache de IA: nenhuma matéria inédita para resumir/traduzir.")
        return 0

    if initial_delay and batch_delay_seconds > 0:
        logger.info("Aguardando %ds após o Briefing para respeitar limite RPM...", batch_delay_seconds)
        time.sleep(batch_delay_seconds)

    logger.info(
        "[Prioridade 2 IA] Enviando %d matéria(s) inédita(s) em lotes de %d (modelos: %s).",
        len(items_to_process),
        batch_size,
        ", ".join(models),
    )

    processed_count = 0
    total_batches = (len(items_to_process) + batch_size - 1) // batch_size

    for batch_idx in range(total_batches):
        if batch_idx > 0 and batch_delay_seconds > 0:
            logger.info("Aguardando %ds antes do lote %d/%d...", batch_delay_seconds, batch_idx + 1, total_batches)
            time.sleep(batch_delay_seconds)

        start = batch_idx * batch_size
        batch = items_to_process[start : start + batch_size]

        payload = [
            {
                "id": item["id"],
                "lang": item.get("lang", "pt"),
                "source": item.get("source", ""),
                "title": item.get("title", ""),
                "raw_summary": enforce_max_length(item.get("summary_raw") or "", 300),
            }
            for item in batch
        ]

        prompt = (
            "Você é o editor de texto do jornal digital 'O Chronographo'.\n"
            "Processe cada item do JSON de entrada seguindo estas regras:\n"
            "1. Gere `summary_pt` em português brasileiro: neutro, direto, factual, zero viés político, "
            "no máximo 2 frases curtas e ESTRITAMENTE até 180 caracteres.\n"
            "2. Não invente dados fora do título/raw_summary. Se raw_summary estiver vazio, sintetize o fato "
            "sem repetir literalmente o título.\n"
            "3. Se `lang` for \"en\", traduza `title` naturalmente para português em `title_pt`; se \"pt\", mantenha `title`.\n"
            "4. Retorne APENAS um array JSON válido:\n"
            '[{"id": "...", "summary_pt": "...", "title_pt": "..."}]\n\n'
            f"Itens:\n{json.dumps(payload, ensure_ascii=False)}"
        )

        try:
            parsed, _used_model = generate_json_with_fallback(
                client=client,
                models=models,
                prompt=prompt,
                temperature=0.2,
                context_label=f"Lote Feed {batch_idx + 1}/{total_batches}",
            )
            if not isinstance(parsed, list):
                raise ValueError("Resposta da IA para o lote não retornou uma lista JSON.")

            by_id = {
                str(entry.get("id")): entry
                for entry in parsed
                if isinstance(entry, dict) and entry.get("id")
            }

            for item in batch:
                ai_entry = by_id.get(item["id"])
                if not ai_entry:
                    apply_fallback_to_items([item])
                    continue

                summary_pt = enforce_max_length(
                    str(ai_entry.get("summary_pt") or "").strip(),
                    MAX_SUMMARY_CHARS,
                )
                if not summary_pt:
                    summary_pt = build_fallback_summary(item)

                item["summary_pt"] = summary_pt
                if item.get("lang") == "en":
                    translated_title = str(ai_entry.get("title_pt") or "").strip()
                    item["title_pt"] = translated_title or item["title"]
                else:
                    item["title_pt"] = item["title"]

                item["ai_processed"] = True
                processed_count += 1

        except Exception as exc:
            print_ai_error(f"Lote Feed {batch_idx + 1}/{total_batches} (todos os modelos)", exc)
            apply_fallback_to_items(batch)

    logger.info("Curadoria de feed concluída: %d/%d matéria(s) processada(s) com IA.", processed_count, len(items_to_process))
    return processed_count


# ---------------------------------------------------------------------------
# Anti-repetição semântica (Agrupamento de fatos repetidos -> related_sources)
# ---------------------------------------------------------------------------


def normalize_title_for_similarity(title: str) -> str:
    """Normaliza título em minúsculas, sem acentos e sem pontuação."""
    no_accents = strip_accents((title or "").lower())
    alnum_only = re.sub(r"[^a-z0-9\s]", " ", no_accents)
    return re.sub(r"\s+", " ", alnum_only).strip()


def extract_relevant_tokens(normalized_title: str) -> set[str]:
    """Extrai palavras relevantes removendo stopwords comuns em português."""
    return {
        tok
        for tok in normalized_title.split()
        if len(tok) >= 2 and tok not in PT_STOPWORDS
    }


def extract_significant_tokens(raw_title: str, normalized_title: str) -> set[str]:
    """
    Extrai tokens significativos para detectar reescritas sobre o mesmo fato:
    palavras longas (>= 5 caracteres) e nomes próprios/siglas capitalizados no título,
    excluindo stopwords e termos jornalísticos genéricos.
    """
    sig: set[str] = {
        tok
        for tok in normalized_title.split()
        if len(tok) >= 5 and tok not in PT_STOPWORDS and tok not in GENERIC_LONG_TOKENS
    }

    # Adiciona nomes próprios ou siglas capitalizados (ex.: STF, Lula, Trump, BC, NASA, SpaceX)
    raw_words = re.findall(r"[A-Za-zÀ-ÖØ-öø-ÿ0-9]+", raw_title or "")
    for idx, word in enumerate(raw_words):
        is_acronym = word.isupper() and len(word) >= 2
        is_proper = idx > 0 and word[:1].isupper() and len(word) >= 3
        if is_acronym or is_proper:
            norm_w = strip_accents(word.lower())
            if norm_w not in PT_STOPWORDS and norm_w not in GENERIC_LONG_TOKENS:
                sig.add(norm_w)

    return sig


def titles_represent_same_event(
    norm_a: str,
    tokens_a: set[str],
    sig_a: set[str],
    norm_b: str,
    tokens_b: set[str],
    sig_b: set[str],
) -> bool:
    """
    Compara dois títulos usando critérios rigorosos de anti-repetição:
    - SequenceMatcher >= 0.58 OU
    - Sobreposição de Jaccard das palavras relevantes >= 0.45 OU
    - 3 ou mais tokens significativos (palavras >= 5 chars / nomes próprios) em comum.
    """
    if not norm_a or not norm_b:
        return False
    if norm_a == norm_b:
        return True
    if SequenceMatcher(None, norm_a, norm_b).ratio() >= 0.58:
        return True
    if len(tokens_a) >= 2 and len(tokens_b) >= 2:
        union = tokens_a | tokens_b
        if union and (len(tokens_a & tokens_b) / len(union)) >= 0.45:
            return True
    if len(sig_a & sig_b) >= 3:
        return True
    return False


def pick_primary_item(cluster: list[dict[str, Any]]) -> dict[str, Any]:
    """
    Escolhe o item principal de um cluster de matérias sobre o mesmo fato:
    prioriza o item com resumo mais completo e/ou publicação mais recente.
    """
    def score(it: dict[str, Any]) -> tuple[int, str, int]:
        summary_text = (it.get("summary_pt") or it.get("summary_raw") or "").strip()
        title_text = (it.get("title_pt") or it.get("title") or "").strip()
        has_distinct_summary = (
            1
            if len(summary_text) >= 40
            and normalize_text_for_match(summary_text) != normalize_text_for_match(title_text)
            else 0
        )
        return (has_distinct_summary, it.get("published_at") or "", len(summary_text))

    return max(cluster, key=score)


def deduplicate_and_cluster(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Agrupa matérias semanticamente equivalentes dentro de uma lista, mantendo 1 item
    principal e anexando as fontes excedentes em `related_sources: [{name, url}]`
    (sem repetir o nome da própria fonte principal nem duplicar veículos).
    """
    if len(items) <= 1:
        return [dict(it) for it in items]

    prepared = []
    for it in items:
        title = it.get("title_pt") or it.get("title") or ""
        norm = normalize_title_for_similarity(title)
        tokens = extract_relevant_tokens(norm)
        sig_tokens = extract_significant_tokens(title, norm)
        prepared.append((it, norm, tokens, sig_tokens))

    clusters: list[list[tuple[dict[str, Any], str, set[str], set[str]]]] = []
    for entry in prepared:
        _item, norm, tokens, sig_tokens = entry
        matched_cluster = None
        for cluster in clusters:
            if any(
                titles_represent_same_event(norm, tokens, sig_tokens, c_norm, c_tokens, c_sig)
                for _c_item, c_norm, c_tokens, c_sig in cluster
            ):
                matched_cluster = cluster
                break
        if matched_cluster is not None:
            matched_cluster.append(entry)
        else:
            clusters.append([entry])

    result: list[dict[str, Any]] = []
    for cluster in clusters:
        cluster_items = [c[0] for c in cluster]
        primary = dict(pick_primary_item(cluster_items))

        primary_source_norm = normalize_text_for_match(primary.get("source", ""))
        primary_url_norm = normalize_url(primary.get("url", ""))

        related: list[dict[str, str]] = []
        seen_names: set[str] = {primary_source_norm} if primary_source_norm else set()
        seen_urls: set[str] = {primary_url_norm} if primary_url_norm else set()

        # Preserva eventuais related_sources prévios do item principal
        for prev_rel in primary.get("related_sources") or []:
            if not isinstance(prev_rel, dict):
                continue
            r_name = str(prev_rel.get("name") or "").strip()
            r_url = normalize_url(str(prev_rel.get("url") or ""))
            r_name_norm = normalize_text_for_match(r_name)
            if r_name and r_url and r_name_norm not in seen_names and r_url not in seen_urls:
                related.append({"name": r_name, "url": r_url})
                seen_names.add(r_name_norm)
                seen_urls.add(r_url)

        # Anexa fontes excedentes dos demais itens do cluster
        for other in cluster_items:
            if other.get("id") == primary.get("id"):
                continue
            o_name = str(other.get("source") or "").strip()
            o_url = normalize_url(str(other.get("url") or ""))
            o_name_norm = normalize_text_for_match(o_name)
            if o_name and o_url and o_name_norm not in seen_names and o_url not in seen_urls:
                related.append({"name": o_name, "url": o_url})
                seen_names.add(o_name_norm)
                seen_urls.add(o_url)

            for sub_rel in other.get("related_sources") or []:
                if not isinstance(sub_rel, dict):
                    continue
                sr_name = str(sub_rel.get("name") or "").strip()
                sr_url = normalize_url(str(sub_rel.get("url") or ""))
                sr_name_norm = normalize_text_for_match(sr_name)
                if sr_name and sr_url and sr_name_norm not in seen_names and sr_url not in seen_urls:
                    related.append({"name": sr_name, "url": sr_url})
                    seen_names.add(sr_name_norm)
                    seen_urls.add(sr_url)

            # Propaga boost caso alguma matéria do mesmo evento tenha batido boost_keywords
            if other.get("boosted"):
                primary["boosted"] = True

        if related:
            primary["related_sources"] = related[:3]
        elif "related_sources" in primary:
            primary.pop("related_sources", None)

        result.append(primary)

    return result


# ---------------------------------------------------------------------------
# Balanceamento de Nichos por subtema (máx. 8-10 itens por subtema, total <= 25)
# ---------------------------------------------------------------------------


def balance_section_by_subtopic(
    items: list[dict[str, Any]],
    tz: timezone | ZoneInfo,
    max_per_subtopic: int,
    section_max_items: int,
) -> list[dict[str, Any]]:
    """
    Garante equilíbrio entre os subtemas de `nichos` (ex.: Relojoaria, Perfumaria,
    Moda Masculina), aplicando anti-repetição em cada subtema, limitando cada subtema
    a `max_per_subtopic` (padrão: 9) e ordenando do mais recente para o mais antigo.
    """
    by_subtopic: dict[str, list[dict[str, Any]]] = {}
    for item in items:
        sub = item.get("subtopic") or "Geral"
        by_subtopic.setdefault(sub, []).append(item)

    balanced: list[dict[str, Any]] = []
    for _sub, bucket in by_subtopic.items():
        deduped_bucket = deduplicate_and_cluster(bucket)
        deduped_bucket.sort(
            key=lambda it: parse_iso_datetime(it.get("published_at"), tz)
            or datetime.min.replace(tzinfo=tz),
            reverse=True,
        )
        balanced.extend(deduped_bucket[:max_per_subtopic])

    balanced.sort(
        key=lambda it: parse_iso_datetime(it.get("published_at"), tz)
        or datetime.min.replace(tzinfo=tz),
        reverse=True,
    )
    return balanced[:section_max_items]


# ---------------------------------------------------------------------------
# Pipeline principal
# ---------------------------------------------------------------------------


def build_existing_indexes(
    existing_feed: dict[str, Any],
) -> tuple[dict[str, dict[str, dict[str, Any]]], dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    """Constrói índices do `data/feed.json` anterior para merge e cache persistente de IA."""
    existing_by_section: dict[str, dict[str, dict[str, Any]]] = {}
    existing_banca: dict[str, dict[str, Any]] = {}
    ai_cache: dict[str, dict[str, Any]] = {}

    for section in existing_feed.get("sections", []):
        sid = section.get("id")
        if not sid:
            continue
        is_orphan = sid in LEGACY_ORPHAN_SECTIONS
        if is_orphan:
            logger.info("Descartando caderno legado órfão '%s' do histórico anterior.", sid)
        bucket: dict[str, dict[str, Any]] = {}
        for item in section.get("items", []):
            norm_url = normalize_url(item.get("url", ""))
            if not norm_url:
                continue
            if not is_orphan:
                bucket[norm_url] = item
            if item.get("summary_pt") and item.get("ai_processed", False):
                ai_cache[norm_url] = item
        if not is_orphan:
            existing_by_section[sid] = bucket

    for item in existing_feed.get("banca", {}).get("items", []):
        norm_url = normalize_url(item.get("url", ""))
        if not norm_url:
            continue
        existing_banca[norm_url] = item
        if item.get("summary_pt") and item.get("ai_processed", False):
            ai_cache[norm_url] = item

    return existing_by_section, existing_banca, ai_cache


def merge_with_cache(
    new_item: dict[str, Any],
    cached_item: dict[str, Any] | None,
) -> dict[str, Any]:
    """Preserva resumo/tradução já gerados pela IA e data de primeira coleta."""
    if not cached_item:
        return new_item

    merged = dict(new_item)
    if cached_item.get("fetched_at"):
        merged["fetched_at"] = cached_item["fetched_at"]

    if cached_item.get("summary_pt") and cached_item.get("ai_processed", False):
        merged["summary_pt"] = cached_item["summary_pt"]
        merged["title_pt"] = cached_item.get("title_pt") or new_item["title"]
        merged["ai_processed"] = True
    return merged


def run_pipeline(config_path: Path, force_briefing: bool = False, dry_run: bool = False) -> None:
    """Executa todo o pipeline de coleta, segurança editorial, Briefing IA e curadoria do feed."""
    config = load_json_file(config_path, default={})
    if not config or "sections" not in config:
        logger.error("Arquivo de configuração inválido ou ausente: %s", config_path)
        sys.exit(1)

    publication_cfg = config.get("publication", {})
    settings_cfg = config.get("settings", {})
    filters_cfg = config.get("filters", {})

    tz_name = publication_cfg.get("timezone", "America/Sao_Paulo")
    tz = get_sao_paulo_tz(tz_name)
    now = now_brt(tz)

    timeout_seconds = int(settings_cfg.get("request_timeout_seconds", 12))
    section_max_items = int(settings_cfg.get("section_max_items", 25))
    nichos_max_per_subtopic = int(settings_cfg.get("nichos_max_per_subtopic", 9))
    banca_max_items = int(settings_cfg.get("banca_max_items", 30))
    banca_max_per_query = int(settings_cfg.get("banca_max_per_query", 7))
    ai_models = get_ai_model_chain(config)
    ai_max_items_per_run = int(settings_cfg.get("ai_max_items_per_run", 20))
    ai_batch_size = int(settings_cfg.get("ai_batch_size", 10))
    ai_batch_delay_seconds = int(settings_cfg.get("ai_batch_delay_seconds", 4))

    blocked_url_patterns = filters_cfg.get("blocked_url_patterns", [])
    blocked_kw_patterns = compile_keyword_patterns(filters_cfg.get("blocked_keywords", []))
    boost_kw_patterns = compile_keyword_patterns(filters_cfg.get("boost_keywords", []))

    existing_feed = load_json_file(FEED_OUTPUT_PATH, default={})
    existing_by_section, existing_banca, ai_cache = build_existing_indexes(existing_feed)

    section_domains: set[str] = set()
    for sec in config.get("sections", []):
        for src in sec.get("sources", []):
            if src.get("domain"):
                section_domains.add(src["domain"].lower().removeprefix("www."))

    session = requests.Session()
    session.headers.update(BROWSER_HEADERS)

    # -----------------------------------------------------------------------
    # 1. Coleta, filtros de segurança e Merge & Prune das 5 Seções
    # -----------------------------------------------------------------------
    output_sections: list[dict[str, Any]] = []
    all_section_urls: set[str] = set()
    all_section_titles: set[str] = set()

    for section in config.get("sections", []):
        sid = section["id"]
        stitle = section["title"]
        retention_hours = int(section.get("retention_hours", 36))
        cutoff = now - timedelta(hours=retention_hours)

        active_subtopics = {
            src["subtopic"] for src in section.get("sources", []) if src.get("subtopic")
        }
        active_langs = {src.get("lang", "pt") for src in section.get("sources", [])}

        logger.info("=== Caderno: %s (retenção: %dh) ===", stitle, retention_hours)

        merged_items: dict[str, dict[str, Any]] = {}
        for norm_url, old_item in existing_by_section.get(sid, {}).items():
            pub_dt = parse_iso_datetime(old_item.get("published_at"), tz)
            if pub_dt is None or pub_dt < cutoff:
                continue
            # Em seções com subtemas (Nichos), descarta subtemas ou idiomas removidos do config
            if active_subtopics and old_item.get("subtopic") not in active_subtopics:
                continue
            if active_langs and old_item.get("lang", "pt") not in active_langs:
                continue

            old_title = old_item.get("title", "")
            old_summary = old_item.get("summary_raw", "")
            if should_discard_item(
                old_item.get("url", ""),
                norm_url,
                old_title,
                old_summary,
                blocked_url_patterns,
                blocked_kw_patterns,
                source_domain=old_item.get("source_domain", ""),
            ):
                continue
            refreshed = dict(old_item)
            refreshed["url"] = norm_url
            refreshed["boosted"] = matches_any_pattern(
                f"{old_title} {old_summary}", boost_kw_patterns
            )
            merged_items[norm_url] = refreshed

        for source in section.get("sources", []):
            src_name = source["name"]
            src_domain = source.get("domain", "")
            src_lang = source.get("lang", "pt")
            src_subtopic = source.get("subtopic")
            src_url = source["url"]
            use_feed_source_name = bool(
                source.get("use_feed_source_name")
                or (not src_domain and "news.google.com" in src_url.lower())
            )

            parsed_feed = fetch_rss_feed(session, src_url, src_name, timeout_seconds)
            if not parsed_feed:
                continue

            added_from_source = 0
            for entry in parsed_feed.entries:
                raw_url, title, summary_raw, resolved_source, resolved_domain = extract_entry_metadata(
                    entry,
                    feed_url=src_url,
                    default_source_name="" if use_feed_source_name else src_name,
                    default_source_domain=src_domain,
                )
                norm_url = normalize_url(raw_url)
                if not norm_url or not title:
                    continue

                if should_discard_item(
                    raw_url,
                    norm_url,
                    title,
                    summary_raw,
                    blocked_url_patterns,
                    blocked_kw_patterns,
                    source_domain=resolved_domain or src_domain,
                ):
                    continue

                pub_dt = parse_entry_datetime(entry, tz, fallback_now=now)
                if pub_dt < cutoff:
                    continue

                display_source = (
                    (resolved_source or resolved_domain or src_subtopic or src_name)
                    if use_feed_source_name
                    else src_name
                )

                candidate_item = {
                    "id": make_item_id(norm_url),
                    "url": norm_url,
                    "title": title,
                    "title_pt": title,
                    "summary_raw": summary_raw,
                    "summary_pt": "",
                    "source": display_source,
                    "source_domain": resolved_domain or src_domain,
                    "lang": src_lang,
                    "section_id": sid,
                    "subtopic": src_subtopic,
                    "published_at": pub_dt.isoformat(timespec="seconds"),
                    "fetched_at": now.isoformat(timespec="seconds"),
                    "boosted": matches_any_pattern(f"{title} {summary_raw}", boost_kw_patterns),
                    "ai_processed": False,
                }

                cached = merged_items.get(norm_url) or ai_cache.get(norm_url)
                merged_items[norm_url] = merge_with_cache(candidate_item, cached)
                added_from_source += 1

            logger.info("  • %s: %d item(ns) válido(s) na janela.", src_name, added_from_source)

        if sid == "nichos" and active_subtopics:
            sorted_items = balance_section_by_subtopic(
                items=list(merged_items.values()),
                tz=tz,
                max_per_subtopic=nichos_max_per_subtopic,
                section_max_items=section_max_items,
            )
        else:
            clustered_items = deduplicate_and_cluster(list(merged_items.values()))
            sorted_items = sorted(
                clustered_items,
                key=lambda it: parse_iso_datetime(it.get("published_at"), tz)
                or datetime.min.replace(tzinfo=tz),
                reverse=True,
            )[:section_max_items]

        for it in sorted_items:
            all_section_urls.add(it["url"])
            all_section_titles.add(normalize_text_for_match(it["title"]))

        output_sections.append(
            {
                "id": sid,
                "title": stitle,
                "default_open": bool(section.get("default_open", False)),
                "retention_hours": retention_hours,
                "items": sorted_items,
            }
        )

    # -----------------------------------------------------------------------
    # 2. Coleta, filtros e Merge & Prune da aba "Banca" (apenas 5 temas gerais)
    # -----------------------------------------------------------------------
    logger.info("=== Aba Banca (descoberta complementar via Google News RSS) ===")
    banca_retention_by_topic = {
        q["topic"]: int(q.get("retention_hours", 36))
        for q in config.get("banca_queries", [])
    }
    active_banca_topics = set(banca_retention_by_topic.keys())

    merged_banca: dict[str, dict[str, Any]] = {}
    for norm_url, old_item in existing_banca.items():
        if norm_url in all_section_urls:
            continue
        if domain_matches(old_item.get("source_domain", ""), section_domains):
            continue
        topic = old_item.get("subtopic") or ""
        # Remove automaticamente temas excluídos da Banca (ex.: Nichos antigos)
        if topic not in active_banca_topics:
            continue
        ret_hours = banca_retention_by_topic.get(topic, 36)
        pub_dt = parse_iso_datetime(old_item.get("published_at"), tz)
        if pub_dt is None or pub_dt < (now - timedelta(hours=ret_hours)):
            continue
        old_title = old_item.get("title", "")
        old_summary = old_item.get("summary_raw", "")
        if should_discard_item(
            old_item.get("url", ""),
            norm_url,
            old_title,
            old_summary,
            blocked_url_patterns,
            blocked_kw_patterns,
        ):
            continue
        refreshed = dict(old_item)
        refreshed["url"] = norm_url
        refreshed["boosted"] = matches_any_pattern(
            f"{old_title} {old_summary}", boost_kw_patterns
        )
        merged_banca[norm_url] = refreshed

    for query_cfg in config.get("banca_queries", []):
        topic = query_cfg["topic"]
        q_lang = query_cfg.get("lang", "pt")
        q_url = query_cfg["url"]
        ret_hours = int(query_cfg.get("retention_hours", 36))
        cutoff = now - timedelta(hours=ret_hours)

        parsed_feed = fetch_rss_feed(session, q_url, f"Banca/{topic}", timeout_seconds)
        if not parsed_feed:
            continue

        added_for_topic = 0
        for entry in parsed_feed.entries:
            if added_for_topic >= banca_max_per_query:
                break

            raw_url, title, summary_raw, resolved_source, resolved_domain = extract_entry_metadata(
                entry,
                feed_url=q_url,
                default_source_name="",
                default_source_domain="",
            )
            norm_url = normalize_url(raw_url)
            if not norm_url or not title:
                continue

            if norm_url in all_section_urls:
                continue
            if normalize_text_for_match(title) in all_section_titles:
                continue
            if domain_matches(resolved_domain, section_domains):
                continue

            if should_discard_item(
                raw_url,
                norm_url,
                title,
                summary_raw,
                blocked_url_patterns,
                blocked_kw_patterns,
            ):
                continue

            pub_dt = parse_entry_datetime(entry, tz, fallback_now=now)
            if pub_dt < cutoff:
                continue

            candidate_item = {
                "id": make_item_id(norm_url),
                "url": norm_url,
                "title": title,
                "title_pt": title,
                "summary_raw": summary_raw,
                "summary_pt": "",
                "source": resolved_source or resolved_domain or "Banca",
                "source_domain": resolved_domain,
                "lang": q_lang,
                "section_id": "banca",
                "subtopic": topic,
                "published_at": pub_dt.isoformat(timespec="seconds"),
                "fetched_at": now.isoformat(timespec="seconds"),
                "boosted": matches_any_pattern(f"{title} {summary_raw}", boost_kw_patterns),
                "ai_processed": False,
            }

            cached = merged_banca.get(norm_url) or ai_cache.get(norm_url)
            merged_banca[norm_url] = merge_with_cache(candidate_item, cached)
            added_for_topic += 1

        logger.info("  • Banca [%s]: %d item(ns) novo(s) selecionado(s).", topic, added_for_topic)

    # Anti-repetição semântica dentro de cada tema da Banca e no conjunto final
    banca_by_topic: dict[str, list[dict[str, Any]]] = {}
    for item in merged_banca.values():
        banca_by_topic.setdefault(item.get("subtopic") or "Geral", []).append(item)

    deduped_banca_pool: list[dict[str, Any]] = []
    for _topic, bucket in banca_by_topic.items():
        deduped_banca_pool.extend(deduplicate_and_cluster(bucket))
    deduped_banca_pool = deduplicate_and_cluster(deduped_banca_pool)

    sorted_banca = sorted(
        deduped_banca_pool,
        key=lambda it: parse_iso_datetime(it.get("published_at"), tz)
        or datetime.min.replace(tzinfo=tz),
        reverse=True,
    )[:banca_max_items]

    # -----------------------------------------------------------------------
    # 3. Camada de IA — PRIORIDADE 1: Briefing -> PRIORIDADE 2: Feed
    # -----------------------------------------------------------------------
    gemini_client, init_error = init_gemini_client()

    briefing_called_ai = maybe_generate_briefing(
        client=gemini_client,
        init_error=init_error,
        models=ai_models,
        sections_list=output_sections,
        config=config,
        now=now,
        tz=tz,
        force_briefing=force_briefing,
        dry_run=dry_run,
    )

    all_final_items: list[dict[str, Any]] = []
    for sec in output_sections:
        all_final_items.extend(sec["items"])
    all_final_items.extend(sorted_banca)

    selected_for_ai, deferred_for_next_run = select_items_for_ai_enrichment(
        all_final_items,
        max_items_per_run=ai_max_items_per_run,
    )

    if gemini_client is not None:
        enrich_new_items_with_ai(
            client=gemini_client,
            models=ai_models,
            items_to_process=selected_for_ai,
            batch_size=ai_batch_size,
            batch_delay_seconds=ai_batch_delay_seconds,
            initial_delay=briefing_called_ai,
        )
        if deferred_for_next_run:
            logger.info(
                "%d matéria(s) excedente(s) acima do teto de %d/execução mantida(s) em fallback para a próxima rodada.",
                len(deferred_for_next_run),
                ai_max_items_per_run,
            )
            apply_fallback_to_items(deferred_for_next_run)
    else:
        apply_fallback_to_items(selected_for_ai + deferred_for_next_run)

    apply_fallback_to_items(
        [it for it in all_final_items if not it.get("summary_pt") or not it.get("title_pt")]
    )

    feed_output = {
        "meta": {
            "publication": publication_cfg.get("name", "O Chronographo"),
            "generated_at": now.isoformat(timespec="seconds"),
            "timezone": tz_name,
            "ai_enabled": gemini_client is not None,
            "total_items": len(all_final_items),
        },
        "sections": output_sections,
        "banca": {
            "title": "Banca",
            "items": sorted_banca,
        },
    }

    if dry_run:
        logger.info("[DRY-RUN] feed.json montado com %d itens (não gravado).", len(all_final_items))
    else:
        save_json_file(FEED_OUTPUT_PATH, feed_output)
        logger.info("Feed salvo em %s (%d itens no total).", FEED_OUTPUT_PATH, len(all_final_items))


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Coletor e curador editorial do jornal estático O Chronographo."
    )
    parser.add_argument(
        "--config",
        type=Path,
        default=DEFAULT_CONFIG_PATH,
        help="Caminho para o arquivo config.json (padrão: ./config.json).",
    )
    parser.add_argument(
        "--force-briefing",
        action="store_true",
        help="Força a geração de um novo data/briefing.json mesmo fora das janelas de edição.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Executa coleta e curadoria sem sobrescrever data/feed.json e data/briefing.json.",
    )
    return parser.parse_args()


if __name__ == "__main__":
    args = parse_args()
    run_pipeline(
        config_path=args.config,
        force_briefing=args.force_briefing,
        dry_run=args.dry_run,
    )
