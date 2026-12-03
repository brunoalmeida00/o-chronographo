#!/usr/bin/env python3
"""
Motor de coleta, filtragem editorial, curadoria e briefing com IA do projeto O Chronographo.

Fluxo principal (Fase 3):
1. Carrega regras editoriais de `config.json`.
2. Lê `data/feed.json` existente para preservar o histórico dentro da janela de retenção
   e reaproveitar resumos/traduções já gerados pela IA (cache persistente).
3. Coleta feeds RSS das 5 seções editoriais e das consultas da aba Banca com timeout e
   resiliência individual por fonte.
4. Limpa HTML, normaliza URLs (removendo parâmetros de tracking), aplica filtros rigorosos
   (URLs bloqueadas, `/perfume/`, `/board/`, palavras-chave bloqueadas, títulos opinativos,
   caracteres CJK e boost) e converte datas para ISO 8601 em America/Sao_Paulo (UTC-3).
5. Mescla, deduplica, remove itens expirados (prune), ordena do mais recente para o
   mais antigo e aplica limites por seção (25) e na Banca (30).
6. Camada de IA (`gemini-2.5-flash` via `google-genai`) em ordem estrita de prioridade
   para nunca estourar limites RPM:
   a) PRIMEIRO gera `data/briefing.json` (1 única chamada enviando os 30 fatos mais
      recentes das últimas 18h, retornando `lead`, `epigraph` e 5-7 fatos centrais).
   b) DEPOIS resume/traduz no máximo 20 matérias inéditas do `feed.json` (priorizando
      `lang == "en"` e depois as mais recentes em PT), em no máximo 2 lotes de 10 com
      pausa de 4 segundos entre requisições.
7. Em caso de erro na API Gemini, imprime traceback completo no stdout para diagnóstico
   no GitHub Actions e aciona fallback gracioso sem quebrar o pipeline.
"""

from __future__ import annotations

import argparse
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
# Constantes, epígrafes clássicas de fallback e logging
# ---------------------------------------------------------------------------

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_PATH = ROOT_DIR / "config.json"
FEED_OUTPUT_PATH = ROOT_DIR / "data" / "feed.json"
BRIEFING_OUTPUT_PATH = ROOT_DIR / "data" / "briefing.json"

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

HARD_BLOCKED_URL_PATTERNS = ("/perfume/", "/board/")
CJK_REGEX = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")
OPINION_TITLE_REGEX = re.compile(
    r"(?:^[\s\"'“”‘’\[\(]*opiniao(?:\b|[:.\-|])|\bopiniao\s*[:.])",
    flags=re.IGNORECASE,
)

PRIORITY_BRIEFING_SECTIONS = [
    "politica-mundo",
    "economia-investimentos",
    "negocios-carreira",
    "tech-ciencia",
]

MAX_SUMMARY_CHARS = 180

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
# Utilitários de fuso horário, texto, URLs e datas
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
# Filtros editoriais de qualidade
# ---------------------------------------------------------------------------


def has_cjk_characters(text: str) -> bool:
    """Retorna True se o texto contiver caracteres CJK (chinês, japonês ou coreano)."""
    return bool(text and CJK_REGEX.search(text))


def is_opinion_title(title: str) -> bool:
    """Bloqueia colunas e textos opinativos identificados no título (ex.: OPINIÃO: / OPINIÃO.)."""
    if not title:
        return False
    normalized = strip_accents(title.lower())
    return bool(OPINION_TITLE_REGEX.search(normalized))


def is_blocked_url(raw_url: str, normalized_url: str, blocked_patterns: list[str]) -> bool:
    """Retorna True se a URL contiver padrão bloqueado (incluindo /perfume/ e /board/)."""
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
    Compila regexes insensíveis a caixa/acento para filtros e boost.
    Preserva espaços finais (ex.: 'concurso ') e pontuação (ex.: 'opinião:', 'opinião.').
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
        if has_trailing_space:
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
) -> bool:
    """Aplica todos os critérios editoriais de descarte sobre uma matéria."""
    if is_blocked_url(raw_url, normalized_url, blocked_url_patterns):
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
        elif " - " in raw_title and not default_source_name:
            parts = raw_title.rsplit(" - ", 1)
            if len(parts[1]) <= 45:
                raw_title = parts[0].strip()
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
# Fallback determinístico e utilitários da Camada de IA (Gemini 2.5 Flash)
# ---------------------------------------------------------------------------


def print_ai_error(context: str, exc: Exception) -> None:
    """Imprime erro detalhado e traceback no stdout para diagnóstico no GitHub Actions."""
    print(f"\n[ERRO GEMINI API - {context}] {type(exc).__name__}: {exc}", flush=True)
    print(traceback.format_exc(), flush=True)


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


def pick_fallback_epigraph(edition_id: str) -> dict[str, str]:
    """Seleciona deterministicamente uma epígrafe clássica variando conforme a edição."""
    digest = hashlib.sha256(edition_id.encode("utf-8")).hexdigest()
    idx = int(digest[:8], 16) % len(FALLBACK_EPIGRAPHS)
    return dict(FALLBACK_EPIGRAPHS[idx])


def strip_json_fences(raw_text: str) -> str:
    """Remove cercas ```json ... ``` caso o modelo as inclua na resposta."""
    cleaned = (raw_text or "").strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    return cleaned.strip()


def init_gemini_client() -> Any | None:
    """Inicializa o cliente oficial `google-genai` se `GEMINI_API_KEY` estiver configurada."""
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        logger.info(
            "GEMINI_API_KEY não configurada. Rodando em modo fallback gracioso (resumos limpos do RSS)."
        )
        return None
    if genai is None or genai_types is None:
        logger.warning(
            "Biblioteca `google-genai` não instalada. Rodando em modo fallback gracioso."
        )
        return None

    try:
        client = genai.Client(api_key=api_key)
        logger.info("Cliente Gemini inicializado com sucesso (google-genai).")
        return client
    except Exception as exc:
        print_ai_error("init_gemini_client", exc)
        return None


# ---------------------------------------------------------------------------
# PRIORIDADE 1 DA IA: Briefing Editorial + Epígrafe (1 chamada única à API)
# ---------------------------------------------------------------------------


def resolve_briefing_window(
    now: datetime,
    windows: list[dict[str, Any]],
    force_briefing: bool,
) -> dict[str, Any] | None:
    """
    Identifica se o horário atual em Brasília está em uma das 3 janelas de edição:
    - Manhã: 05h00–08h59 (pronta para as 06h)
    - Meio-Dia: 11h00–14h59 (pronta para as 12h)
    - Noite: 17h00–20h59 (pronta para as 18h)
    Com `force_briefing=True`, escolhe a edição mais coerente com o período atual.
    """
    hour = now.hour
    for window in windows:
        if int(window["start_hour"]) <= hour <= int(window["end_hour"]):
            return window

    if not force_briefing:
        return None

    by_slug = {w["slug"]: w for w in windows}
    if hour < 11 and "manha" in by_slug:
        return by_slug["manha"]
    if hour < 17 and "meio-dia" in by_slug:
        return by_slug["meio-dia"]
    if "noite" in by_slug:
        return by_slug["noite"]
    return windows[0] if windows else None


def collect_briefing_candidates(
    sections_list: list[dict[str, Any]],
    now: datetime,
    tz: timezone | ZoneInfo,
    lookback_hours: int,
    candidate_limit: int = 30,
) -> list[dict[str, Any]]:
    """
    Seleciona os `candidate_limit` (padrão: 30) fatos mais recentes das últimas
    `lookback_hours` (padrão: 18h), priorizando Política e Mundo, Economia e Investimentos,
    Negócios e Carreira e Tecnologia e Ciência.
    """
    cutoff = now - timedelta(hours=lookback_hours)
    section_titles = {s["id"]: s["title"] for s in sections_list}
    priority_rank = {sid: idx for idx, sid in enumerate(PRIORITY_BRIEFING_SECTIONS)}

    priority_items: list[dict[str, Any]] = []
    secondary_items: list[dict[str, Any]] = []

    for section in sections_list:
        sid = section["id"]
        for item in section.get("items", []):
            pub_dt = parse_iso_datetime(item.get("published_at"), tz)
            if pub_dt is None or pub_dt < cutoff:
                continue
            enriched = {**item, "_section_title": section_titles.get(sid, sid)}
            if sid in priority_rank:
                priority_items.append(enriched)
            else:
                secondary_items.append(enriched)

    # Garante diversidade entre os 4 cadernos prioritários + recência e boost
    priority_items.sort(key=lambda it: it.get("published_at") or "", reverse=True)
    priority_items.sort(key=lambda it: 0 if it.get("boosted") else 1)

    # Intercala por caderno prioritário para evitar que um único caderno domine os 30 candidatos
    by_sec: dict[str, list[dict[str, Any]]] = {sid: [] for sid in PRIORITY_BRIEFING_SECTIONS}
    for it in priority_items:
        by_sec[it["section_id"]].append(it)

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

    if len(candidates) < 10 and secondary_items:
        secondary_items.sort(key=lambda it: it.get("published_at") or "", reverse=True)
        for cand in secondary_items:
            if cand["id"] not in seen_ids:
                candidates.append(cand)
                seen_ids.add(cand["id"])
            if len(candidates) >= min(candidate_limit, 15):
                break

    return candidates


def build_fallback_briefing(
    edition_id: str,
    edition_label: str,
    now: datetime,
    candidates: list[dict[str, Any]],
    min_items: int,
    max_items: int,
) -> dict[str, Any]:
    """Cria um briefing estruturado de fallback (com epígrafe clássica) quando a IA falha."""
    selected: list[dict[str, Any]] = []
    seen_sections: dict[str, int] = {}

    for item in candidates:
        sec_title = item.get("_section_title", "Geral")
        if seen_sections.get(sec_title, 0) >= 2 and len(candidates) > max_items:
            continue
        selected.append(item)
        seen_sections[sec_title] = seen_sections.get(sec_title, 0) + 1
        if len(selected) >= max_items:
            break

    if len(selected) < min_items:
        selected_ids = {it["id"] for it in selected}
        for item in candidates:
            if item["id"] not in selected_ids:
                selected.append(item)
                selected_ids.add(item["id"])
            if len(selected) >= min_items:
                break

    briefing_items = [
        {
            "title": it.get("title_pt") or it.get("title", ""),
            "summary": it.get("summary_pt") or build_fallback_summary(it),
            "category": it.get("_section_title", "Geral"),
            "sources": [
                {
                    "name": it.get("source", "Fonte"),
                    "url": it.get("url", ""),
                }
            ],
        }
        for it in selected
    ]

    return {
        "edition_id": edition_id,
        "edition_label": edition_label,
        "edition_date": now.strftime("%Y-%m-%d"),
        "updated_at": now.isoformat(timespec="seconds"),
        "ai_generated": False,
        "lead": f"Os principais acontecimentos reunidos nas últimas horas para a {edition_label}.",
        "epigraph": pick_fallback_epigraph(edition_id),
        "items": briefing_items,
    }


def maybe_generate_briefing(
    client: Any | None,
    sections_list: list[dict[str, Any]],
    config: dict[str, Any],
    now: datetime,
    tz: timezone | ZoneInfo,
    force_briefing: bool,
    dry_run: bool,
) -> bool:
    """
    Executa como PRIORIDADE 1 da IA: gera `data/briefing.json` em 1 única chamada à API.
    Retorna True se uma chamada à API Gemini foi efetivamente realizada (para controle de pausa).
    """
    settings = config.get("settings", {})
    windows = settings.get("briefing_windows", [])
    lookback_hours = int(settings.get("briefing_lookback_hours", 18))
    candidate_limit = int(settings.get("briefing_candidate_limit", 30))
    min_items = int(settings.get("briefing_min_items", 5))
    max_items = int(settings.get("briefing_max_items", 7))
    model_name = settings.get("ai_model", "gemini-2.5-flash")

    window = resolve_briefing_window(now, windows, force_briefing)
    if window is None:
        logger.info(
            "Briefing: horário em Brasília (%s) fora das janelas (05h-08h59, 11h-14h59, 17h-20h59).",
            now.strftime("%H:%M"),
        )
        return False

    edition_date = now.strftime("%Y-%m-%d")
    edition_id = f"{edition_date}-{window['slug']}"
    edition_label = window["label"]

    existing = load_json_file(BRIEFING_OUTPUT_PATH, default={})
    same_edition = existing.get("edition_id") == edition_id
    existing_has_ai = bool(existing.get("ai_generated", False))

    if same_edition and existing_has_ai and not force_briefing:
        logger.info(
            "Briefing: '%s' (%s) já foi gerado com IA hoje. Pulando.",
            edition_label,
            edition_id,
        )
        return False

    if same_edition and not existing_has_ai and client is None and not force_briefing:
        logger.info(
            "Briefing: '%s' (%s) já existe em fallback e sem GEMINI_API_KEY. Pulando.",
            edition_label,
            edition_id,
        )
        return False

    candidates = collect_briefing_candidates(
        sections_list=sections_list,
        now=now,
        tz=tz,
        lookback_hours=lookback_hours,
        candidate_limit=candidate_limit,
    )
    if not candidates:
        logger.warning(
            "Briefing: nenhuma matéria encontrada nas últimas %dh. Mantendo briefing anterior.",
            lookback_hours,
        )
        return False

    prev_epigraph_author = ""
    if isinstance(existing.get("epigraph"), dict):
        prev_epigraph_author = str(existing["epigraph"].get("author") or "").strip()

    briefing_payload: dict[str, Any] | None = None
    called_gemini = False

    if client is not None:
        called_gemini = True
        logger.info(
            "[Prioridade 1 IA] Gerando '%s' (%s) com %s usando %d matérias das últimas %dh.",
            edition_label,
            edition_id,
            model_name,
            len(candidates),
            lookback_hours,
        )
        candidate_map = {item["id"]: item for item in candidates}
        url_to_candidate = {item["url"]: item for item in candidates}

        prompt_items = [
            {
                "id": item["id"],
                "category": item.get("_section_title", ""),
                "source": item.get("source", ""),
                "published_at": item.get("published_at", ""),
                "boosted": bool(item.get("boosted", False)),
                "title": item.get("title_pt") or item.get("title", ""),
                "summary": (item.get("summary_pt") or item.get("summary_raw") or "")[:360],
            }
            for item in candidates
        ]

        avoid_author_clause = (
            f" Evite repetir o autor da edição anterior ({prev_epigraph_author})."
            if prev_epigraph_author
            else ""
        )

        prompt = (
            f"Você é o editor-chefe de 'O Chronographo', preparando a {edition_label} ({edition_date}).\n"
            f"A partir das {len(prompt_items)} notícias das últimas {lookback_hours} horas abaixo, "
            f"produza uma síntese jornalística de alto padrão (estilo The Economist / Nexo) com {min_items} a {max_items} fatos centrais.\n\n"
            "Regras editoriais obrigatórias:\n"
            "1. `lead`: 1 frase editorial concisa, sóbria e neutra resumindo o tom do período. "
            "PROIBIDO usar clichês de IA ('Mergulhe em...', 'Confira tudo...', 'Em um cenário dinâmico...', 'Fique por dentro...').\n"
            "2. `epigraph`: objeto {\"text\": \"...\", \"author\": \"...\"} contendo uma Frase do Dia real, "
            "concisa e inspiradora em português de um grande pensador, filósofo ou escritor (ex.: Sêneca, "
            "Marco Aurélio, Montaigne, Machado de Assis, Fernando Pessoa, Epicteto, Aristóteles, Schopenhauer, "
            f"Blaise Pascal, Baltasar Gracián).{avoid_author_clause}\n"
            "3. `items`: entre 5 e 7 fatos mais relevantes, priorizando Política e Mundo, Economia e Investimentos, "
            "Negócios e Carreira e Tecnologia e Ciência. Agrupe coberturas sobre o mesmo evento em um só item. "
            "Tom de redação séria, zero viés político, sem sensacionalismo.\n"
            "   Cada item deve ter:\n"
            "   - `title`: manchete factual e direta em português brasileiro.\n"
            "   - `summary`: 2 a 3 frases objetivas, densas e informativas.\n"
            "   - `category`: nome exato do caderno ('Política e Mundo', 'Economia e Investimentos', "
            "'Negócios e Carreira', 'Tecnologia e Ciência').\n"
            "   - `source_ids`: array com 1 a 3 IDs exatos das matérias de entrada que embasam o fato.\n"
            "4. Retorne APENAS JSON válido no formato:\n"
            '{"lead": "...", "epigraph": {"text": "...", "author": "..."}, '
            '"items": [{"title": "...", "summary": "...", "category": "...", "source_ids": ["..."]}]}\n\n'
            f"Notícias candidatas:\n{json.dumps(prompt_items, ensure_ascii=False)}"
        )

        try:
            response = client.models.generate_content(
                model=model_name,
                contents=prompt,
                config=genai_types.GenerateContentConfig(
                    response_mime_type="application/json",
                    temperature=0.25,
                ),
            )
            raw_response_text = response.text or ""
            parsed = json.loads(strip_json_fences(raw_response_text))
            raw_items = parsed.get("items") if isinstance(parsed, dict) else None
            if not isinstance(raw_items, list) or not raw_items:
                raise ValueError(f"Resposta de briefing da IA sem itens válidos: {raw_response_text[:300]}")

            validated_items: list[dict[str, Any]] = []
            for entry in raw_items[:max_items]:
                if not isinstance(entry, dict):
                    continue
                title = str(entry.get("title") or "").strip()
                summary = str(entry.get("summary") or "").strip()
                category = str(entry.get("category") or "Geral").strip()

                sources: list[dict[str, str]] = []
                seen_urls: set[str] = set()

                source_ids = entry.get("source_ids") or []
                if isinstance(source_ids, list):
                    for sid in source_ids:
                        src_item = candidate_map.get(str(sid))
                        if src_item and src_item["url"] not in seen_urls:
                            sources.append(
                                {
                                    "name": src_item.get("source", "Fonte"),
                                    "url": src_item["url"],
                                }
                            )
                            seen_urls.add(src_item["url"])

                # Aceita também `sources` diretos se a URL pertencer aos candidatos reais
                if not sources and isinstance(entry.get("sources"), list):
                    for src_obj in entry["sources"]:
                        if not isinstance(src_obj, dict):
                            continue
                        norm_u = normalize_url(str(src_obj.get("url") or ""))
                        matched = url_to_candidate.get(norm_u)
                        if matched and matched["url"] not in seen_urls:
                            sources.append(
                                {
                                    "name": matched.get("source") or str(src_obj.get("name") or "Fonte"),
                                    "url": matched["url"],
                                }
                            )
                            seen_urls.add(matched["url"])

                if title and summary and sources:
                    validated_items.append(
                        {
                            "title": title,
                            "summary": summary,
                            "category": category,
                            "sources": sources,
                        }
                    )

            epigraph_raw = parsed.get("epigraph") if isinstance(parsed, dict) else None
            if (
                isinstance(epigraph_raw, dict)
                and str(epigraph_raw.get("text") or "").strip()
                and str(epigraph_raw.get("author") or "").strip()
            ):
                epigraph = {
                    "text": str(epigraph_raw["text"]).strip().strip("“”\"'"),
                    "author": str(epigraph_raw["author"]).strip(),
                }
            else:
                epigraph = pick_fallback_epigraph(edition_id)

            if validated_items:
                briefing_payload = {
                    "edition_id": edition_id,
                    "edition_label": edition_label,
                    "edition_date": edition_date,
                    "updated_at": now.isoformat(timespec="seconds"),
                    "ai_generated": True,
                    "lead": str(parsed.get("lead") or "").strip(),
                    "epigraph": epigraph,
                    "items": validated_items,
                }
            else:
                raise ValueError("Briefing da IA não retornou itens com fontes válidas.")
        except Exception as exc:
            print_ai_error("Briefing Editorial", exc)

    if briefing_payload is None:
        briefing_payload = build_fallback_briefing(
            edition_id=edition_id,
            edition_label=edition_label,
            now=now,
            candidates=candidates,
            min_items=min_items,
            max_items=max_items,
        )

    if dry_run:
        logger.info(
            "[DRY-RUN] Briefing '%s' montado com %d itens (ai_generated=%s, epígrafe=%s).",
            edition_label,
            len(briefing_payload["items"]),
            briefing_payload["ai_generated"],
            briefing_payload["epigraph"]["author"],
        )
    else:
        save_json_file(BRIEFING_OUTPUT_PATH, briefing_payload)
        logger.info(
            "Briefing salvo em %s (%s, %d itens, ai_generated=%s).",
            BRIEFING_OUTPUT_PATH,
            edition_label,
            len(briefing_payload["items"]),
            briefing_payload["ai_generated"],
        )

    return called_gemini


# ---------------------------------------------------------------------------
# PRIORIDADE 2 DA IA: Resumo e tradução do Feed (máx. 20 itens / 2 lotes de 10)
# ---------------------------------------------------------------------------


def select_items_for_ai_enrichment(
    all_items: list[dict[str, Any]],
    max_items_per_run: int,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """
    Separa matérias inéditas em:
    - `selected`: até `max_items_per_run` (20) matérias priorizando `lang == "en"` primeiro
      e depois as mais recentes em português.
    - `deferred`: excedentes acima da cota da execução (recebem fallback limpo agora e
      permanecem com `ai_processed=False` para a próxima execução).
    """
    pending = [
        item
        for item in all_items
        if not (item.get("ai_processed") and item.get("summary_pt"))
    ]

    # Deduplica por ID mantendo referência a todos os objetos com o mesmo ID
    unique_pending: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for item in pending:
        if item["id"] not in seen_ids:
            unique_pending.append(item)
            seen_ids.add(item["id"])

    # Prioridade: 1) lang == "en" (tradução obrigatória), 2) mais recentes primeiro
    unique_pending.sort(key=lambda it: it.get("published_at") or "", reverse=True)
    unique_pending.sort(key=lambda it: 0 if it.get("lang") == "en" else 1)

    selected = unique_pending[:max_items_per_run]
    deferred = unique_pending[max_items_per_run:]
    return selected, deferred


def enrich_new_items_with_ai(
    client: Any,
    items_to_process: list[dict[str, Any]],
    model_name: str,
    batch_size: int = 10,
    batch_delay_seconds: int = 4,
    initial_delay: bool = False,
) -> int:
    """
    Envia até 20 matérias inéditas em no máximo 2 lotes de 10 (com `time.sleep(4)` entre
    requisições) para gerar `summary_pt` e `title_pt` (para fontes em inglês).
    """
    if not items_to_process:
        logger.info("Cache de IA: nenhuma matéria inédita para resumir/traduzir.")
        return 0

    if initial_delay and batch_delay_seconds > 0:
        logger.info("Aguardando %ds após o Briefing para respeitar limite RPM...", batch_delay_seconds)
        time.sleep(batch_delay_seconds)

    en_count = sum(1 for it in items_to_process if it.get("lang") == "en")
    logger.info(
        "[Prioridade 2 IA] Enviando %d matéria(s) inédita(s) (%d em EN) para %s em lotes de %d.",
        len(items_to_process),
        en_count,
        model_name,
        batch_size,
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
                "raw_summary": (item.get("summary_raw") or "")[:500],
            }
            for item in batch
        ]

        prompt = (
            "Você é o editor de texto do jornal digital 'O Chronographo'.\n"
            "Processe cada item do JSON de entrada seguindo rigorosamente estas regras:\n"
            "1. Gere `summary_pt` em português brasileiro: neutro, direto, factual, zero viés político, "
            "no máximo 2 frases curtas e ESTRITAMENTE no máximo 180 caracteres.\n"
            "2. Não invente dados que não estejam no título ou no raw_summary. Se raw_summary estiver vazio, "
            "formule uma síntese objetiva baseada estritamente no título sem repeti-lo literalmente.\n"
            "3. Se `lang` for \"en\", traduza `title` naturalmente para português brasileiro em `title_pt` "
            "(tom jornalístico). Se `lang` for \"pt\", devolva o próprio título original em `title_pt`.\n"
            "4. Retorne APENAS um array JSON válido no formato:\n"
            '[{"id": "...", "summary_pt": "...", "title_pt": "..."}]\n\n'
            f"Itens de entrada:\n{json.dumps(payload, ensure_ascii=False)}"
        )

        try:
            response = client.models.generate_content(
                model=model_name,
                contents=prompt,
                config=genai_types.GenerateContentConfig(
                    response_mime_type="application/json",
                    temperature=0.2,
                ),
            )
            parsed = json.loads(strip_json_fences(response.text or ""))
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
            print_ai_error(f"Lote Feed {batch_idx + 1}/{total_batches}", exc)
            apply_fallback_to_items(batch)

    logger.info("Curadoria de feed concluída: %d/%d matéria(s) processada(s) com IA.", processed_count, len(items_to_process))
    return processed_count


# ---------------------------------------------------------------------------
# Pipeline principal (Coleta -> Filtros -> Merge & Prune -> Briefing IA -> Feed IA)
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
        bucket: dict[str, dict[str, Any]] = {}
        for item in section.get("items", []):
            norm_url = normalize_url(item.get("url", ""))
            if not norm_url:
                continue
            bucket[norm_url] = item
            if item.get("summary_pt") and item.get("ai_processed", False):
                ai_cache[norm_url] = item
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
    """Executa todo o pipeline de coleta, filtragem, Briefing IA e curadoria do feed."""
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
    banca_max_items = int(settings_cfg.get("banca_max_items", 30))
    banca_max_per_query = int(settings_cfg.get("banca_max_per_query", 6))
    ai_model = settings_cfg.get("ai_model", "gemini-2.5-flash")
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
    # 1. Coleta, filtros editoriais e Merge & Prune das 5 Seções
    # -----------------------------------------------------------------------
    output_sections: list[dict[str, Any]] = []
    all_section_urls: set[str] = set()
    all_section_titles: set[str] = set()

    for section in config.get("sections", []):
        sid = section["id"]
        stitle = section["title"]
        retention_hours = int(section.get("retention_hours", 36))
        cutoff = now - timedelta(hours=retention_hours)

        logger.info("=== Caderno: %s (retenção: %dh) ===", stitle, retention_hours)

        merged_items: dict[str, dict[str, Any]] = {}
        for norm_url, old_item in existing_by_section.get(sid, {}).items():
            pub_dt = parse_iso_datetime(old_item.get("published_at"), tz)
            if pub_dt is None or pub_dt < cutoff:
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
            merged_items[norm_url] = refreshed

        for source in section.get("sources", []):
            src_name = source["name"]
            src_domain = source.get("domain", "")
            src_lang = source.get("lang", "pt")
            src_subtopic = source.get("subtopic")
            src_url = source["url"]

            parsed_feed = fetch_rss_feed(session, src_url, src_name, timeout_seconds)
            if not parsed_feed:
                continue

            added_from_source = 0
            for entry in parsed_feed.entries:
                raw_url, title, summary_raw, _resolved_source, resolved_domain = extract_entry_metadata(
                    entry,
                    feed_url=src_url,
                    default_source_name=src_name,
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
                    "source": src_name,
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

        sorted_items = sorted(
            merged_items.values(),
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
    # 2. Coleta, filtros e Merge & Prune da aba "Banca"
    # -----------------------------------------------------------------------
    logger.info("=== Aba Banca (fontes externas via Google News RSS) ===")
    banca_retention_by_topic = {
        q["topic"]: int(q.get("retention_hours", 36))
        for q in config.get("banca_queries", [])
    }

    merged_banca: dict[str, dict[str, Any]] = {}
    for norm_url, old_item in existing_banca.items():
        if norm_url in all_section_urls:
            continue
        if domain_matches(old_item.get("source_domain", ""), section_domains):
            continue
        topic = old_item.get("subtopic") or ""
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

    sorted_banca = sorted(
        merged_banca.values(),
        key=lambda it: parse_iso_datetime(it.get("published_at"), tz)
        or datetime.min.replace(tzinfo=tz),
        reverse=True,
    )[:banca_max_items]

    # -----------------------------------------------------------------------
    # 3. Camada de IA — ORDEM ESTRITA DE PRIORIDADE (anti-estouro RPM)
    # -----------------------------------------------------------------------
    gemini_client = init_gemini_client()

    # PRIORIDADE 1: Briefing Editorial + Epígrafe (1 chamada única)
    briefing_called_ai = maybe_generate_briefing(
        client=gemini_client,
        sections_list=output_sections,
        config=config,
        now=now,
        tz=tz,
        force_briefing=force_briefing,
        dry_run=dry_run,
    )

    # PRIORIDADE 2: Até 20 itens inéditos do feed (EN primeiro, lotes de 10 com sleep 4s)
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
            items_to_process=selected_for_ai,
            model_name=ai_model,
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

    # Garantia final de integridade dos campos em todos os itens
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
