/**
 * O Chronographo — Aplicação Editorial Estática (Fase 6 · V1.1 · ES Modules)
 * Briefing estilo Correspondente + Clima Open-Meteo, 6 cadernos com contador dinâmico
 * de não lidas, anti-repetição (related_sources), marcação de lidas e UX mobile.
 */

const STORAGE_KEYS = {
  THEME: 'chronographo_theme',
  SAVED: 'chronographo_saved_v1',
  READ_URLS: 'chronographo_read_urls',
  WEATHER: 'chronographo_weather_cache',
};

const DATA_URLS = {
  BRIEFING: './data/briefing.json',
  FEED: './data/feed.json',
};

const WEATHER_TTL_MS = 30 * 60 * 1000; // 30 minutos para previsão
const CITY_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas para cidade/coordenadas

const PAGE_SIZE = 5;
const MAX_READ_URLS = 300;
const NICHOS_TOPICS = ['Relojoaria', 'Perfumaria', 'Moda Masculina'];
const BANCA_CORE_TOPICS = ['Política', 'Economia', 'Negócios', 'Tecnologia', 'Ciência'];

const SECTION_DISPLAY_TITLES = {
  'politica-mundo': 'Política & Mundo',
  'negocios-carreira': 'Negócios & Carreira',
  'economia-investimentos': 'Economia & Investimentos',
  'tecnologia-inovacao': 'Tecnologia & Inovação',
  'ciencia-espaco': 'Ciência & Espaço',
  nichos: 'Nichos',
};

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'ref',
  'ref_src',
  'ref_url',
  'cmpid',
  'oc',
  'yclid',
  'igshid',
  'si',
]);

const FALLBACK_EPIGRAPHS = [
  { text: 'Não é que tenhamos pouco tempo; é que perdemos muito dele.', author: 'Sêneca' },
  { text: 'A felicidade da sua vida depende da qualidade dos seus pensamentos.', author: 'Marco Aurélio' },
  { text: 'A clareza é a boa-fé dos filósofos.', author: 'Vauvenargues' },
  { text: 'O tempo é um tecido invisível em que se pode bordar tudo.', author: 'Machado de Assis' },
  { text: 'Não são as coisas que perturbam os homens, mas os juízos que fazem sobre elas.', author: 'Epicteto' },
  { text: 'O essencial raramente faz ruído; é preciso serenidade para ouvi-lo.', author: 'Arthur Schopenhauer' },
];

const state = {
  activeTab: 'briefing',
  briefing: null,
  briefingError: false,
  feed: null,
  feedError: false,
  weather: null,
  weatherLoadingGps: false,
  openSectionId: null, // Accordion exclusivo: no máximo 1 caderno aberto por vez
  visibleCounts: new Map(),
  nichosSubtopic: 'Todos',
  bancaTopic: 'Todos',
  savedMap: new Map(),
  readUrls: [], // Array ordenado (máx. 300 URLs normalizadas)
  readUrlSet: new Set(),
  toastTimer: null,
};

// ---------------------------------------------------------------------------
// Utilitários de segurança, URLs normalizadas, datas e formatação
// ---------------------------------------------------------------------------

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeUrl(url) {
  if (!url || typeof url !== 'string') return '#';
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed, window.location.href);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    return '#';
  }
  return '#';
}

function normalizeUrlForRead(url) {
  const safe = sanitizeUrl(url);
  if (!safe || safe === '#') return '';
  try {
    const parsed = new URL(safe);
    parsed.hash = '';
    const kept = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (lower.startsWith('utm_') || lower.startsWith('gaa_') || TRACKING_PARAMS.has(lower)) {
        continue;
      }
      kept.push([k, v]);
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]));
    parsed.search = '';
    for (const [k, v] of kept) {
      parsed.searchParams.append(k, v);
    }
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '');
    }
    return parsed.href;
  } catch {
    return safe;
  }
}

function normalizeForCompare(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function formatFullPortugueseDate(date = new Date()) {
  const formatted = new Intl.DateTimeFormat('pt-BR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date);
  return formatted.charAt(0).toUpperCase() + formatted.slice(1);
}

function formatRelativeTime(isoString, { prefix = '' } = {}) {
  if (!isoString) return '';
  const target = new Date(isoString);
  if (Number.isNaN(target.getTime())) return '';

  const diffMs = Date.now() - target.getTime();
  const diffMin = Math.floor(diffMs / 60000);

  if (diffMin < 1) return prefix ? `${prefix} agora` : 'agora';
  if (diffMin < 60) return prefix ? `${prefix} há ${diffMin} min` : `há ${diffMin} min`;

  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return prefix ? `${prefix} há ${diffHours}h` : `há ${diffHours}h`;

  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return prefix ? `${prefix} ontem` : 'ontem';
  return prefix ? `${prefix} há ${diffDays}d` : `há ${diffDays}d`;
}

function formatClosingTime(isoString) {
  if (!isoString) return '';
  const dt = new Date(isoString);
  if (Number.isNaN(dt.getTime())) return '';

  const formatted = new Intl.DateTimeFormat('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'America/Sao_Paulo',
  }).format(dt);

  return `Fechamento às ${formatted.replace(':', 'h')}`;
}

function pickClientFallbackEpigraph(seed = '') {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_EPIGRAPHS[hash % FALLBACK_EPIGRAPHS.length];
}

function getCompletionMessage(briefingData) {
  const id = String(briefingData?.edition_id || '').toLowerCase();
  const label = String(briefingData?.edition_label || '').toLowerCase();

  if (id.includes('manha') || label.includes('manhã')) {
    return 'Resumo concluído — você está preparado para começar o dia.';
  }
  if (id.includes('meio-dia') || id.includes('tarde') || label.includes('meio-dia') || label.includes('tarde')) {
    return 'Resumo concluído — você está atualizado para o restante do dia.';
  }
  return 'Resumo concluído — você encerra o dia bem informado.';
}

function normalizeBriefingSections(data) {
  if (Array.isArray(data?.sections) && data.sections.length > 0) {
    return data.sections;
  }

  const legacyItems = Array.isArray(data?.items) ? data.items : [];
  if (legacyItems.length === 0) return [];

  const kickerMap = {
    'Política & Mundo': 'BRASÍLIA & POLÍTICA',
    'Política e Mundo': 'BRASÍLIA & POLÍTICA',
    'Economia & Investimentos': 'ECONOMIA & MERCADOS',
    'Economia e Investimentos': 'ECONOMIA & MERCADOS',
    'Negócios & Carreira': 'EMPRESAS & NEGÓCIOS',
    'Negócios e Carreira': 'EMPRESAS & NEGÓCIOS',
    'Tecnologia & Inovação': 'TECNOLOGIA & INOVAÇÃO',
    'Ciência & Espaço': 'CIÊNCIA & ESPAÇO',
  };

  const grouped = new Map();
  for (const item of legacyItems) {
    const kicker = kickerMap[item.category] || String(item.category || 'NO RADAR').toUpperCase();
    if (!grouped.has(kicker)) grouped.set(kicker, []);
    grouped.get(kicker).push(item);
  }

  const blocks = [];
  for (const [kicker, group] of grouped.entries()) {
    const leadItem = group[0];
    const bodyParts = [];
    const sources = [];
    const seenUrls = new Set();
    const seenNames = new Set();

    for (const it of group) {
      const summary = String(it.summary || '').trim();
      if (summary) {
        bodyParts.push(/[.!?…]$/.test(summary) ? summary : `${summary}.`);
      }
      for (const src of Array.isArray(it.sources) ? it.sources : []) {
        const u = sanitizeUrl(src.url);
        const name = String(src.name || 'Fonte').trim();
        if (u !== '#' && !seenUrls.has(u) && !seenNames.has(name.toLowerCase())) {
          sources.push({ name, url: u });
          seenUrls.add(u);
          seenNames.add(name.toLowerCase());
        }
      }
    }

    blocks.push({
      kicker,
      headline: String(leadItem.title || '').trim(),
      body: bodyParts.join(' '),
      sources,
    });
  }

  return blocks;
}

// ---------------------------------------------------------------------------
// Ícones SVG finos (stroke 1.5px, estilo Lucide)
// ---------------------------------------------------------------------------

function bookmarkIconSvg() {
  return `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/>
    </svg>
  `;
}

function chevronDownSvg() {
  return `
    <svg class="section-block__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="6 9 12 15 18 9"/>
    </svg>
  `;
}

function checkIconSvg(className = 'briefing-completion__icon') {
  return `
    <svg class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="20 6 9 17 4 12"/>
    </svg>
  `;
}

function trashIconSvg() {
  return `
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="3 6 5 6 21 6"/>
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
      <path d="M10 11v6M14 11v6"/>
      <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>
    </svg>
  `;
}

function mapWmoWeather(code, isDay) {
  const day = isDay !== 0;
  const c = Number(code);

  if (c === 0) {
    return {
      label: day ? 'Céu limpo' : 'Noite limpa',
      icon: day ? 'sun' : 'moon',
    };
  }
  if (c === 1) {
    return {
      label: day ? 'Predomínio de sol' : 'Poucas nuvens',
      icon: day ? 'sun' : 'moon',
    };
  }
  if (c === 2) {
    return {
      label: 'Parcialmente nublado',
      icon: day ? 'cloud-sun' : 'cloud-moon',
    };
  }
  if (c === 3) {
    return { label: 'Nublado', icon: 'cloud' };
  }
  if (c === 45 || c === 48) {
    return { label: 'Neblina', icon: 'fog' };
  }
  if (c >= 51 && c <= 57) {
    return { label: 'Garoa', icon: 'drizzle' };
  }
  if ((c >= 61 && c <= 67) || (c >= 80 && c <= 82)) {
    return { label: c >= 65 || c === 82 ? 'Chuva forte' : 'Chuva', icon: 'rain' };
  }
  if ((c >= 71 && c <= 77) || c === 85 || c === 86) {
    return { label: 'Neve', icon: 'snow' };
  }
  if (c >= 95) {
    return { label: 'Tempestade', icon: 'storm' };
  }
  return { label: 'Tempo estável', icon: day ? 'cloud-sun' : 'cloud-moon' };
}

function weatherIconSvg(kind) {
  const attrs = 'class="weather-line__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  switch (kind) {
    case 'sun':
      return `<svg ${attrs}><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`;
    case 'moon':
      return `<svg ${attrs}><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;
    case 'cloud-sun':
      return `<svg ${attrs}><path d="M12 2v2M4.93 4.93l1.41 1.41M20 12h2M19.07 4.93l-1.41 1.41M15.95 12.65a4 4 0 0 0-5.92-4.6"/><path d="M13 22H7a5 5 0 1 1 4.9-6H13a3 3 0 0 1 0 6Z"/></svg>`;
    case 'cloud-moon':
      return `<svg ${attrs}><path d="M13 16a3 3 0 1 1 0 6H7a5 5 0 1 1 4.9-6Z"/><path d="M18.38 14.37A4 4 0 0 0 16.5 7.2a4.5 4.5 0 0 1-5.17-5.17 5 5 0 0 0-2.9 6.6"/></svg>`;
    case 'fog':
      return `<svg ${attrs}><path d="M4 14.9A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.24"/><path d="M5 19h14M7 22h10"/></svg>`;
    case 'drizzle':
      return `<svg ${attrs}><path d="M4 14.9A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.24"/><path d="M8 19v2M12 17v2M16 19v2"/></svg>`;
    case 'rain':
      return `<svg ${attrs}><path d="M4 14.9A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.24"/><path d="M8 15v5M12 17v5M16 15v5"/></svg>`;
    case 'storm':
      return `<svg ${attrs}><path d="M4 14.9A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.24"/><path d="m13 12-3 5h4l-3 5"/></svg>`;
    case 'snow':
      return `<svg ${attrs}><path d="M4 14.9A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.24"/><path d="M8 19h.01M12 18h.01M16 19h.01M10 21h.01M14 21h.01"/></svg>`;
    default:
      return `<svg ${attrs}><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>`;
  }
}

// ---------------------------------------------------------------------------
// Previsão do Tempo Editorial (Open-Meteo + IP silencioso + GPS opcional)
// ---------------------------------------------------------------------------

function readWeatherCache() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.WEATHER);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeWeatherCache(data) {
  try {
    localStorage.setItem(STORAGE_KEYS.WEATHER, JSON.stringify(data));
  } catch {
    // Ignora restrição de armazenamento
  }
}

async function fetchJsonWithTimeout(url, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function detectLocationByIp() {
  // 1. GeoJS (gratuito, rápido, CORS-friendly)
  try {
    const geo = await fetchJsonWithTimeout('https://get.geojs.io/v1/ip/geo.json', 5500);
    const lat = Number(geo.latitude);
    const lon = Number(geo.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      return {
        lat,
        lon,
        city: String(geo.city || geo.region || '').trim(),
        source: 'ip',
      };
    }
  } catch {
    // Segue para fallback ipwho.is
  }

  // 2. Fallback ipwho.is
  const ipwho = await fetchJsonWithTimeout('https://ipwho.is/', 5500);
  if (ipwho && ipwho.success !== false) {
    const lat = Number(ipwho.latitude);
    const lon = Number(ipwho.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      return {
        lat,
        lon,
        city: String(ipwho.city || ipwho.region || '').trim(),
        source: 'ip',
      };
    }
  }
  throw new Error('Falha na geolocalização por IP');
}

function getGpsCoords() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('Geolocalização indisponível'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
      (err) => reject(err),
      { enableHighAccuracy: false, timeout: 9000, maximumAge: 15 * 60 * 1000 }
    );
  });
}

async function reverseGeocodeCity(lat, lon) {
  try {
    const url = `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lon)}&localityLanguage=pt`;
    const data = await fetchJsonWithTimeout(url, 5500);
    return String(data.city || data.locality || data.principalSubdivision || '').trim();
  } catch {
    return '';
  }
}

async function fetchOpenMeteo(lat, lon) {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(lat)}` +
    `&longitude=${encodeURIComponent(lon)}` +
    '&current=temperature_2m,weather_code,is_day' +
    '&daily=temperature_2m_max,temperature_2m_min' +
    '&timezone=auto&forecast_days=1';
  const data = await fetchJsonWithTimeout(url, 6500);
  const current = data?.current;
  const daily = data?.daily;
  if (!current || typeof current.temperature_2m !== 'number') {
    throw new Error('Resposta Open-Meteo incompleta');
  }
  return {
    temp: Math.round(current.temperature_2m),
    weatherCode: current.weather_code,
    isDay: current.is_day,
    min: Array.isArray(daily?.temperature_2m_min) ? Math.round(daily.temperature_2m_min[0]) : null,
    max: Array.isArray(daily?.temperature_2m_max) ? Math.round(daily.temperature_2m_max[0]) : null,
  };
}

function renderWeatherBlock() {
  const container = document.getElementById('briefing-weather');
  if (!container) return;

  const w = state.weather;
  if (!w || typeof w.temp !== 'number') {
    container.hidden = true;
    container.innerHTML = '';
    return;
  }

  const info = mapWmoWeather(w.weatherCode, w.isDay);
  const hasRange = typeof w.min === 'number' && typeof w.max === 'number';
  const cityLabel = w.city || '';

  container.hidden = false;
  container.innerHTML = `
    <button
      type="button"
      class="weather-line"
      data-action="refresh-weather-gps"
      title="Toque para atualizar o clima usando a localização do dispositivo"
      aria-label="Previsão do tempo: ${w.temp} graus, ${escapeHtml(info.label)}${cityLabel ? ` em ${escapeHtml(cityLabel)}` : ''}. Toque para atualizar com GPS."
    >
      ${weatherIconSvg(info.icon)}
      <span class="weather-line__temp">${w.temp}°C</span>
      <span class="weather-line__sep" aria-hidden="true">·</span>
      <span class="weather-line__desc">${escapeHtml(info.label)}</span>
      ${
        hasRange
          ? `<span class="weather-line__sep" aria-hidden="true">·</span><span class="weather-line__range">${w.min}° / ${w.max}°</span>`
          : ''
      }
      ${
        cityLabel
          ? `<span class="weather-line__sep" aria-hidden="true">·</span><span class="weather-line__city">${escapeHtml(cityLabel)}</span>`
          : ''
      }
    </button>
  `;
}

async function initWeather({ forceGps = false } = {}) {
  const now = Date.now();
  const cached = readWeatherCache();

  // Exibe cache imediatamente se ainda válido
  if (!forceGps && cached && typeof cached.temp === 'number') {
    state.weather = cached;
    renderWeatherBlock();
    if (now - Number(cached.weatherUpdatedAt || 0) < WEATHER_TTL_MS) {
      return;
    }
  }

  try {
    let loc = null;

    if (forceGps) {
      if (state.weatherLoadingGps) return;
      state.weatherLoadingGps = true;
      try {
        const coords = await getGpsCoords();
        const city = await reverseGeocodeCity(coords.lat, coords.lon);
        loc = { lat: coords.lat, lon: coords.lon, city: city || cached?.city || '', source: 'gps' };
      } finally {
        state.weatherLoadingGps = false;
      }
    } else if (
      cached &&
      Number.isFinite(Number(cached.lat)) &&
      Number.isFinite(Number(cached.lon)) &&
      now - Number(cached.cityUpdatedAt || 0) < CITY_TTL_MS
    ) {
      loc = {
        lat: Number(cached.lat),
        lon: Number(cached.lon),
        city: cached.city || '',
        source: cached.source || 'ip',
      };
    } else {
      // Verifica se permissão GPS já foi concedida antes (sem disparar popup)
      let gpsGranted = false;
      try {
        if (navigator.permissions && navigator.permissions.query) {
          const perm = await navigator.permissions.query({ name: 'geolocation' });
          gpsGranted = perm.state === 'granted';
        }
      } catch {
        gpsGranted = false;
      }

      if (gpsGranted) {
        try {
          const coords = await getGpsCoords();
          const city = await reverseGeocodeCity(coords.lat, coords.lon);
          loc = { lat: coords.lat, lon: coords.lon, city, source: 'gps' };
        } catch {
          loc = await detectLocationByIp();
        }
      } else {
        loc = await detectLocationByIp();
      }
    }

    const forecast = await fetchOpenMeteo(loc.lat, loc.lon);
    const updated = {
      lat: loc.lat,
      lon: loc.lon,
      city: loc.city,
      source: loc.source,
      cityUpdatedAt:
        !forceGps && cached?.cityUpdatedAt && now - cached.cityUpdatedAt < CITY_TTL_MS
          ? cached.cityUpdatedAt
          : now,
      ...forecast,
      weatherUpdatedAt: now,
    };

    state.weather = updated;
    writeWeatherCache(updated);
    renderWeatherBlock();

    if (forceGps) {
      showToast(updated.city ? `Clima atualizado para ${updated.city}` : 'Clima atualizado');
    }
  } catch {
    // Falha silenciosa: não renderiza erro nem polui o Briefing
    if (forceGps) {
      showToast('Não foi possível obter a localização');
    }
  }
}

// ---------------------------------------------------------------------------
// Persistência: Tema, Leituras Salvas & Matérias Lidas (localStorage)
// ---------------------------------------------------------------------------

function applyTheme(theme, { persist = true } = {}) {
  const resolved = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = resolved;

  const metaTheme = document.getElementById('meta-theme-color');
  if (metaTheme) {
    metaTheme.setAttribute('content', resolved === 'dark' ? '#0B121E' : '#F9F8F6');
  }

  const toggleBtn = document.getElementById('btn-theme-toggle');
  if (toggleBtn) {
    const label = resolved === 'dark' ? 'Mudar para modo claro' : 'Mudar para modo escuro';
    toggleBtn.setAttribute('aria-label', label);
    toggleBtn.setAttribute('title', label);
  }

  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEYS.THEME, resolved);
    } catch {
      // Ignora restrição de armazenamento
    }
  }
}

function loadReadUrls() {
  state.readUrls = [];
  state.readUrlSet.clear();
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.READ_URLS);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (typeof entry === 'string' && entry.trim()) {
          const norm = normalizeUrlForRead(entry);
          if (norm && !state.readUrlSet.has(norm)) {
            state.readUrls.push(norm);
            state.readUrlSet.add(norm);
          }
        }
      }
      if (state.readUrls.length > MAX_READ_URLS) {
        state.readUrls = state.readUrls.slice(-MAX_READ_URLS);
        state.readUrlSet = new Set(state.readUrls);
      }
    }
  } catch {
    state.readUrls = [];
    state.readUrlSet.clear();
  }
}

function persistReadUrls() {
  try {
    localStorage.setItem(STORAGE_KEYS.READ_URLS, JSON.stringify(state.readUrls));
  } catch {
    // Ignora restrição de armazenamento
  }
}

function isUrlRead(url) {
  const norm = normalizeUrlForRead(url);
  return Boolean(norm && state.readUrlSet.has(norm));
}

function isItemRead(item) {
  if (!item) return false;
  if (isUrlRead(item.url)) return true;
  if (Array.isArray(item.related_sources)) {
    return item.related_sources.some((src) => isUrlRead(src?.url));
  }
  return false;
}

function markUrlAsRead(url) {
  const norm = normalizeUrlForRead(url);
  if (!norm) return;

  if (state.readUrlSet.has(norm)) {
    state.readUrls = state.readUrls.filter((u) => u !== norm);
  }
  state.readUrls.push(norm);
  if (state.readUrls.length > MAX_READ_URLS) {
    state.readUrls = state.readUrls.slice(-MAX_READ_URLS);
  }
  state.readUrlSet = new Set(state.readUrls);
  persistReadUrls();

  // Atualiza visual imediatamente em todas as ocorrências na página sem recarregar
  document.querySelectorAll('[data-item-read-url]').forEach((el) => {
    if (el.dataset.itemReadUrl === norm) {
      el.classList.add('is-read');
    }
  });
  document.querySelectorAll('a.source-link[data-read-url]').forEach((el) => {
    if (el.dataset.readUrl === norm) {
      el.classList.add('is-read');
    }
  });

  // Atualiza em tempo real os contadores de não lidas de TODOS os cadernos na Edição
  updateSectionUnreadCounters();
  renderSavedDrawerBody();
}

function loadSavedItems() {
  state.savedMap.clear();
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.SAVED);
    if (!raw) return;
    const list = JSON.parse(raw);
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item && item.url && item.title) {
          state.savedMap.set(item.url, item);
        }
      }
    }
  } catch {
    state.savedMap.clear();
  }
}

function persistSavedItems() {
  try {
    localStorage.setItem(STORAGE_KEYS.SAVED, JSON.stringify(Array.from(state.savedMap.values())));
  } catch {
    // Ignora restrição de armazenamento
  }
}

function updateSavedBadge() {
  const badge = document.getElementById('saved-count-badge');
  if (!badge) return;
  const count = state.savedMap.size;
  badge.textContent = String(count);
  badge.hidden = count === 0;
}

function syncBookmarkButtonsForUrl(url, isSaved) {
  document.querySelectorAll('.bookmark-btn[data-url]').forEach((btn) => {
    if (btn.dataset.url === url) {
      btn.classList.toggle('is-saved', isSaved);
      btn.setAttribute('aria-pressed', String(isSaved));
      btn.setAttribute('aria-label', isSaved ? 'Remover dos salvos' : 'Salvar matéria');
      btn.setAttribute('title', isSaved ? 'Remover dos salvos' : 'Salvar matéria');
    }
  });
}

function toggleSavedItem(payload) {
  const url = sanitizeUrl(payload.url);
  if (!url || url === '#') return;

  if (state.savedMap.has(url)) {
    state.savedMap.delete(url);
    persistSavedItems();
    updateSavedBadge();
    syncBookmarkButtonsForUrl(url, false);
    renderSavedDrawerBody();
    showToast('Removida das leituras salvas');
  } else {
    state.savedMap.set(url, {
      id: payload.id || url,
      url,
      title: payload.title || 'Matéria sem título',
      source: payload.source || 'O Chronographo',
      published_at: payload.published_at || '',
      saved_at: new Date().toISOString(),
    });
    persistSavedItems();
    updateSavedBadge();
    syncBookmarkButtonsForUrl(url, true);
    renderSavedDrawerBody();
    showToast('Guardada nas leituras salvas');
  }
}

function clearReadSavedItems() {
  const removedUrls = [];
  for (const [url] of state.savedMap.entries()) {
    if (isUrlRead(url)) {
      removedUrls.push(url);
    }
  }
  if (removedUrls.length === 0) return;

  for (const url of removedUrls) {
    state.savedMap.delete(url);
    syncBookmarkButtonsForUrl(url, false);
  }
  persistSavedItems();
  updateSavedBadge();
  renderSavedDrawerBody();

  const msg =
    removedUrls.length === 1
      ? '1 leitura concluída removida'
      : `${removedUrls.length} leituras concluídas removidas`;
  showToast(msg);
}

function clearAllSavedItems() {
  if (state.savedMap.size === 0) return;
  const urls = Array.from(state.savedMap.keys());
  state.savedMap.clear();
  persistSavedItems();
  updateSavedBadge();
  urls.forEach((url) => syncBookmarkButtonsForUrl(url, false));
  renderSavedDrawerBody();
  showToast('Leituras salvas limpas');
}

function showToast(message) {
  const toast = document.getElementById('toast');
  if (!toast) return;

  if (state.toastTimer) clearTimeout(state.toastTimer);
  toast.textContent = message;
  toast.hidden = false;

  requestAnimationFrame(() => toast.classList.add('is-visible'));

  state.toastTimer = window.setTimeout(() => {
    toast.classList.remove('is-visible');
    window.setTimeout(() => {
      toast.hidden = true;
    }, 160);
  }, 2000);
}

// ---------------------------------------------------------------------------
// Progresso de Leitura (Briefing) & Botão Voltar ao Topo (Edição)
// ---------------------------------------------------------------------------

function updateScrollIndicators() {
  const progressTrack = document.getElementById('reading-progress-track');
  const progressFill = document.getElementById('reading-progress-fill');
  const progressLabel = document.getElementById('briefing-progress-label');
  const completionEl = document.getElementById('briefing-completion');
  const backToTopBtn = document.getElementById('btn-back-to-top');

  const hasBriefingContent =
    state.activeTab === 'briefing' &&
    normalizeBriefingSections(state.briefing).length > 0;

  if (progressTrack && progressFill) {
    progressTrack.classList.toggle('is-visible', hasBriefingContent);

    if (hasBriefingContent) {
      const totalScrollable = Math.max(
        1,
        document.documentElement.scrollHeight - window.innerHeight
      );
      let pct;
      if (document.documentElement.scrollHeight <= window.innerHeight + 40) {
        pct = 100;
      } else {
        const scrolled = Math.max(0, window.scrollY);
        pct = Math.min(100, Math.max(0, Math.round((scrolled / totalScrollable) * 100)));
      }

      progressFill.style.width = `${pct}%`;
      if (progressLabel) {
        progressLabel.textContent = `${pct}% lido`;
      }
      if (completionEl) {
        completionEl.classList.toggle('is-complete', pct >= 95);
      }
    } else {
      progressFill.style.width = '0%';
    }
  }

  if (backToTopBtn) {
    const showBackToTop = state.activeTab === 'edicao' && window.scrollY > 450;
    if (showBackToTop) {
      backToTopBtn.hidden = false;
      requestAnimationFrame(() => backToTopBtn.classList.add('is-visible'));
    } else {
      backToTopBtn.classList.remove('is-visible');
      backToTopBtn.hidden = true;
    }
  }
}

// ---------------------------------------------------------------------------
// Componente Editorial de Matéria (Edição & Banca — Zero Cards + related_sources)
// ---------------------------------------------------------------------------

function renderStory(item, { isLead = false, showTopic = false } = {}) {
  const safeUrl = sanitizeUrl(item.url);
  const normReadUrl = normalizeUrlForRead(safeUrl);
  const relatedSources = Array.isArray(item.related_sources) ? item.related_sources : [];
  const read = isItemRead(item);

  const headline = (item.title_pt || item.title || '').trim();
  const rawSummary = (item.summary_pt || item.summary_raw || '').trim();
  const showSummary =
    rawSummary.length > 0 &&
    normalizeForCompare(rawSummary) !== normalizeForCompare(headline);

  const relTime = formatRelativeTime(item.published_at);
  const isSaved = state.savedMap.has(safeUrl);

  const isEnglish = item.lang === 'en';
  const wasTranslated =
    isEnglish &&
    (Boolean(item.ai_processed) ||
      (Boolean(item.title_pt) &&
        normalizeForCompare(item.title_pt) !== normalizeForCompare(item.title)));

  const metaParts = [
    `<span class="story__source">${escapeHtml(item.source || 'Fonte')}</span>`,
  ];
  if (relTime) {
    metaParts.push(
      `<time datetime="${escapeHtml(item.published_at || '')}">${escapeHtml(relTime)}</time>`
    );
  }
  if (showTopic && item.subtopic) {
    metaParts.push(`<span class="story__topic">${escapeHtml(item.subtopic)}</span>`);
  }
  if (item.boosted) {
    metaParts.push(`<span class="story__flag">Destaque</span>`);
  }
  if (isEnglish) {
    metaParts.push(`<span class="story__lang">${wasTranslated ? 'Traduzido' : 'EN'}</span>`);
  }

  const metaHtml =
    metaParts.join('<span class="story__sep" aria-hidden="true">·</span>') +
    `<span class="read-indicator"> <span class="story__sep" aria-hidden="true">·</span> Lido</span>`;

  let relatedHtml = '';
  if (relatedSources.length > 0) {
    const links = relatedSources
      .map((src) => {
        const href = sanitizeUrl(src.url);
        const normRel = normalizeUrlForRead(href);
        return `<a class="story__related-link" href="${escapeHtml(href)}" data-read-url="${escapeHtml(normRel)}" data-parent-read-url="${escapeHtml(normReadUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(src.name || 'Fonte')} <span aria-hidden="true">↗</span></a>`;
      })
      .join('<span class="story__sep" aria-hidden="true">·</span>');

    relatedHtml = `
      <div class="story__related">
        <span class="story__related-label">Também em:</span>
        ${links}
      </div>
    `;
  }

  return `
    <article class="story${isLead ? ' story--lead' : ''}${read ? ' is-read' : ''}" data-item-read-url="${escapeHtml(normReadUrl)}">
      <div class="story__top">
        <div class="story__meta">${metaHtml}</div>
        <button
          type="button"
          class="bookmark-btn${isSaved ? ' is-saved' : ''}"
          data-action="toggle-save"
          data-id="${escapeHtml(item.id || safeUrl)}"
          data-url="${escapeHtml(safeUrl)}"
          data-title="${escapeHtml(headline)}"
          data-source="${escapeHtml(item.source || 'O Chronographo')}"
          data-published="${escapeHtml(item.published_at || '')}"
          aria-pressed="${isSaved ? 'true' : 'false'}"
          aria-label="${isSaved ? 'Remover dos salvos' : 'Salvar matéria'}"
          title="${isSaved ? 'Remover dos salvos' : 'Salvar matéria'}"
        >
          ${bookmarkIconSvg()}
        </button>
      </div>

      <h3 class="story__headline">
        <a href="${escapeHtml(safeUrl)}" data-read-url="${escapeHtml(normReadUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(headline)}</a>
      </h3>

      ${showSummary ? `<p class="story__summary">${escapeHtml(rawSummary)}</p>` : ''}
      ${relatedHtml}
    </article>
  `;
}

// ---------------------------------------------------------------------------
// Aba 1 — Briefing (Formato Despacho de Correspondente + Clima + Epígrafe)
// ---------------------------------------------------------------------------

function renderBriefing() {
  const root = document.getElementById('briefing-root');
  if (!root) return;

  if (state.briefingError) {
    root.innerHTML = `
      <div class="editorial-state" role="alert">
        <h2 class="editorial-state__title">Não foi possível carregar o Briefing</h2>
        <p class="editorial-state__text">Verifique sua conexão e tente novamente.</p>
        <button type="button" class="editorial-action-link" data-action="retry-load">Tentar novamente</button>
      </div>
    `;
    return;
  }

  const data = state.briefing;
  const blocks = normalizeBriefingSections(data);

  if (!data || blocks.length === 0) {
    root.innerHTML = `
      <div class="editorial-state">
        <h2 class="editorial-state__title">Briefing em preparação</h2>
        <p class="editorial-state__text">O próximo despacho editorial será publicado automaticamente antes da janela de leitura.</p>
      </div>
    `;
    return;
  }

  const editionLabel = data.edition_label || 'Edição do Dia';
  const closingTime = formatClosingTime(data.updated_at);
  const cleanLead = (data.lead || '').replace(/\s*\(modo fallback sem IA\)\.?$/i, '.').trim();

  const epigraph =
    data.epigraph && data.epigraph.text && data.epigraph.author
      ? data.epigraph
      : pickClientFallbackEpigraph(data.edition_id || data.edition_date || 'chronographo');

  const sectionsHtml = blocks
    .map((block) => {
      const kicker = String(block.kicker || 'NO RADAR').trim();
      const headline = String(block.headline || '').trim();
      const body = String(block.body || '').trim();
      const sources = Array.isArray(block.sources) ? block.sources : [];

      const sourcesHtml = sources
        .map((src) => {
          const href = sanitizeUrl(src.url);
          const normSrc = normalizeUrlForRead(href);
          const read = Boolean(normSrc && state.readUrlSet.has(normSrc));
          return `<a class="source-link${read ? ' is-read' : ''}" href="${escapeHtml(href)}" data-read-url="${escapeHtml(normSrc)}" target="_blank" rel="noopener noreferrer">${escapeHtml(src.name || 'Fonte')} <span aria-hidden="true">↗</span></a>`;
        })
        .join('<span class="source-sep" aria-hidden="true">·</span>');

      return `
        <article class="dispatch-block">
          <span class="dispatch-block__kicker">${escapeHtml(kicker)}</span>
          ${headline ? `<h2 class="dispatch-block__headline">${escapeHtml(headline)}</h2>` : ''}
          ${body ? `<p class="dispatch-block__body">${escapeHtml(body)}</p>` : ''}
          ${
            sourcesHtml
              ? `<div class="dispatch-block__sources"><span class="dispatch-block__sources-label">Fontes:</span> ${sourcesHtml}</div>`
              : ''
          }
        </article>
      `;
    })
    .join('');

  const completionText = getCompletionMessage(data);
  const colophonText =
    data.ai_generated === true
      ? 'Síntese e curadoria geradas por modelo de IA calibrado para O Chronographo.'
      : 'Síntese automática organizada a partir das manchetes mais recentes.';

  root.innerHTML = `
    <div class="briefing-header">
      <div class="briefing-header__edition">
        <span class="eyebrow">${escapeHtml(editionLabel)}</span>
        ${closingTime ? `<span class="masthead__sep" aria-hidden="true">·</span><time class="briefing-header__time" datetime="${escapeHtml(data.updated_at || '')}">${escapeHtml(closingTime)}</time>` : ''}
      </div>
      <span id="briefing-progress-label" class="briefing-progress-label" aria-live="off">0% lido</span>
    </div>

    <div id="briefing-weather" class="briefing-weather" hidden></div>

    <blockquote class="epigraph">
      <p class="epigraph__quote">“${escapeHtml(epigraph.text)}”</p>
      <cite class="epigraph__author">${escapeHtml(epigraph.author)}</cite>
    </blockquote>

    ${cleanLead ? `<p class="briefing-lead">${escapeHtml(cleanLead)}</p>` : ''}

    <div class="dispatch-sections">
      ${sectionsHtml}
    </div>

    <div id="briefing-completion" class="briefing-completion">
      ${checkIconSvg()}
      <p class="briefing-completion__text">${escapeHtml(completionText)}</p>
    </div>

    <p class="briefing-colophon">${escapeHtml(colophonText)}</p>
  `;

  renderWeatherBlock();
  updateScrollIndicators();
}

// ---------------------------------------------------------------------------
// Aba 2 — Edição (6 Cadernos · Accordion Exclusivo · Contador Dinâmico)
// ---------------------------------------------------------------------------

function getNichosTopics() {
  return ['Todos', ...NICHOS_TOPICS];
}

function getEligibleSectionItems(section) {
  const items = Array.isArray(section.items) ? section.items : [];
  if (section.id === 'nichos') {
    const allowedSet = new Set(NICHOS_TOPICS);
    return items.filter((it) => !it.subtopic || allowedSet.has(it.subtopic));
  }
  return items;
}

function getFilteredSectionItems(section) {
  const eligible = getEligibleSectionItems(section);
  if (section.id === 'nichos' && state.nichosSubtopic !== 'Todos') {
    return eligible.filter((it) => it.subtopic === state.nichosSubtopic);
  }
  return eligible;
}

function formatSectionUnreadMarkup(section) {
  const eligible = getEligibleSectionItems(section);
  const total = eligible.length;
  const unread = eligible.filter((it) => !isItemRead(it)).length;

  if (total > 0 && unread === 0) {
    return {
      isDone: true,
      html: `${checkIconSvg('section-block__check')}<span>Concluído</span>`,
    };
  }
  const label = unread === 1 ? '1 não lida' : `${unread} não lidas`;
  return {
    isDone: false,
    html: escapeHtml(label),
  };
}

function updateSectionUnreadCounters() {
  const sections = state.feed?.sections;
  if (!Array.isArray(sections)) return;

  for (const section of sections) {
    const countEl = document.querySelector(
      `.section-block[data-section-id="${CSS.escape(section.id)}"] .section-block__count`
    );
    if (!countEl) continue;
    const { isDone, html } = formatSectionUnreadMarkup(section);
    countEl.classList.toggle('is-done', isDone);
    countEl.innerHTML = html;
  }
}

function renderSectionStoriesMarkup(section) {
  const isNichos = section.id === 'nichos';
  const filteredItems = getFilteredSectionItems(section);
  const visibleLimit = state.visibleCounts.get(section.id) || PAGE_SIZE;
  const visibleItems = filteredItems.slice(0, visibleLimit);
  const remaining = filteredItems.length - visibleItems.length;

  let listHtml = '';
  if (visibleItems.length === 0) {
    listHtml = `<p class="loading-text">Nenhuma nota recente encontrada neste recorte.</p>`;
  } else {
    listHtml = `
      <div class="story-list">
        ${visibleItems
          .map((item, idx) =>
            renderStory(item, {
              isLead: idx === 0,
              showTopic: isNichos && state.nichosSubtopic === 'Todos',
            })
          )
          .join('')}
      </div>
    `;
  }

  let paginationHtml = '';
  if (remaining > 0) {
    const nextBatch = Math.min(PAGE_SIZE, remaining);
    const noun = nextBatch === 1 ? 'nota' : 'notas';
    paginationHtml = `
      <div class="section-pagination">
        <button
          type="button"
          class="load-more-link"
          data-action="load-more"
          data-section-id="${escapeHtml(section.id)}"
        >
          Carregar mais ${nextBatch} ${noun}
        </button>
      </div>
    `;
  }

  return `${listHtml}${paginationHtml}`;
}

function renderSectionBody(section) {
  if (section.id === 'nichos') {
    const topics = getNichosTopics();
    const links = topics
      .map((topic) => {
        const active = state.nichosSubtopic === topic;
        return `
          <button
            type="button"
            class="text-filter${active ? ' is-active active' : ''}"
            role="tab"
            aria-selected="${active ? 'true' : 'false'}"
            data-action="filter-nichos"
            data-topic="${escapeHtml(topic)}"
          >
            ${escapeHtml(topic)}
          </button>
        `;
      })
      .join('');
    return `
      <div id="nichos-filter-bar" class="text-filter-bar" role="tablist" aria-label="Filtrar subtemas de Nichos">${links}</div>
      <div id="nichos-list-container">${renderSectionStoriesMarkup(section)}</div>
    `;
  }
  return renderSectionStoriesMarkup(section);
}

function renderEdicao() {
  const root = document.getElementById('edicao-root');
  if (!root) return;

  if (state.feedError) {
    root.innerHTML = `
      <div class="editorial-state" role="alert">
        <h2 class="editorial-state__title">Não foi possível carregar os cadernos</h2>
        <p class="editorial-state__text">Verifique sua conexão e tente novamente.</p>
        <button type="button" class="editorial-action-link" data-action="retry-load">Tentar novamente</button>
      </div>
    `;
    return;
  }

  const sections = state.feed?.sections;
  if (!Array.isArray(sections) || sections.length === 0) {
    root.innerHTML = `
      <div class="editorial-state">
        <h2 class="editorial-state__title">Edição sem matérias no momento</h2>
        <p class="editorial-state__text">Os cadernos serão preenchidos na próxima atualização automática.</p>
      </div>
    `;
    return;
  }

  const html = sections
    .map((section) => {
      const isOpen = state.openSectionId === section.id;
      const displayTitle = SECTION_DISPLAY_TITLES[section.id] || section.title || section.id;
      const { isDone, html: countMarkup } = formatSectionUnreadMarkup(section);
      const bodyId = `section-body-${section.id}`;

      return `
        <section class="section-block${isOpen ? ' is-open' : ''}" data-section-id="${escapeHtml(section.id)}">
          <button
            type="button"
            class="section-block__trigger"
            data-action="toggle-section"
            data-section-id="${escapeHtml(section.id)}"
            aria-expanded="${isOpen ? 'true' : 'false'}"
            aria-controls="${escapeHtml(bodyId)}"
          >
            <h2 class="section-block__title">${escapeHtml(displayTitle)}</h2>
            <span class="section-block__right">
              <span class="section-block__count${isDone ? ' is-done' : ''}">${countMarkup}</span>
              ${chevronDownSvg()}
            </span>
          </button>
          <div id="${escapeHtml(bodyId)}" class="section-block__body"${isOpen ? '' : ' hidden'}>
            ${isOpen ? renderSectionBody(section) : ''}
          </div>
        </section>
      `;
    })
    .join('');

  root.innerHTML = `
    <div class="tab-intro">
      <span class="eyebrow tab-intro__eyebrow">Edição Completa</span>
      <p class="tab-intro__subtitle">Seu feed de notícias organizado por caderno, direto das fontes selecionadas.</p>
    </div>
    <div class="sections-list">${html}</div>
  `;
}

function handleExclusiveAccordionToggle(sectionId) {
  const wasOpen = state.openSectionId === sectionId;
  const previousId = state.openSectionId;

  state.openSectionId = wasOpen ? null : sectionId;

  if (previousId && previousId !== sectionId) {
    updateSectionDom(previousId);
  }
  updateSectionDom(sectionId);

  if (!wasOpen) {
    const newlyOpened = document.querySelector(
      `.section-block[data-section-id="${CSS.escape(sectionId)}"]`
    );
    if (newlyOpened) {
      requestAnimationFrame(() => {
        const rect = newlyOpened.getBoundingClientRect();
        if (rect.top < 12 || rect.top > window.innerHeight * 0.55) {
          newlyOpened.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    }
  }

  updateScrollIndicators();
}

function updateSectionDom(sectionId) {
  const section = state.feed?.sections?.find((s) => s.id === sectionId);
  if (!section) return;

  const container = document.querySelector(
    `.section-block[data-section-id="${CSS.escape(sectionId)}"]`
  );
  if (!container) return;

  const isOpen = state.openSectionId === sectionId;
  container.classList.toggle('is-open', isOpen);

  const trigger = container.querySelector('.section-block__trigger');
  const body = container.querySelector('.section-block__body');
  if (trigger) trigger.setAttribute('aria-expanded', String(isOpen));
  if (body) {
    body.hidden = !isOpen;
    body.innerHTML = isOpen ? renderSectionBody(section) : '';
  }
}

function handleNichosFilterClick(button, topic) {
  const section = state.feed?.sections?.find((s) => s.id === 'nichos');
  if (!section) return;

  state.nichosSubtopic = topic;
  state.visibleCounts.set('nichos', PAGE_SIZE);

  const bar = document.getElementById('nichos-filter-bar');
  if (bar) {
    bar.querySelectorAll('.text-filter').forEach((btn) => {
      const active = btn.dataset.topic === topic;
      btn.classList.toggle('is-active', active);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
  }
  button.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });

  const listContainer = document.getElementById('nichos-list-container');
  if (listContainer) {
    listContainer.innerHTML = renderSectionStoriesMarkup(section);
  }
}

// ---------------------------------------------------------------------------
// Aba 3 — Banca (Grade 2 Colunas + Barra de Filtros sem reset de rolagem)
// ---------------------------------------------------------------------------

function getBancaItems() {
  const raw = Array.isArray(state.feed?.banca?.items) ? state.feed.banca.items : [];
  const allowedCore = new Set(BANCA_CORE_TOPICS);
  return raw.filter((it) => !it.subtopic || allowedCore.has(it.subtopic));
}

function getBancaTopics(items) {
  const present = new Set(items.map((it) => it.subtopic).filter(Boolean));
  const ordered = BANCA_CORE_TOPICS.filter((t) => present.has(t));
  return ['Todos', ...ordered];
}

function renderBancaListOnly() {
  const container = document.getElementById('banca-list-container');
  if (!container) return;

  const items = getBancaItems();
  const filtered =
    state.bancaTopic === 'Todos'
      ? items
      : items.filter((it) => it.subtopic === state.bancaTopic);

  if (filtered.length === 0) {
    container.innerHTML = `<p class="loading-text">Nenhuma matéria encontrada neste tema.</p>`;
    return;
  }

  container.innerHTML = `<div class="banca-grid">${filtered
    .map((item) => renderStory(item, { showTopic: true }))
    .join('')}</div>`;
}

function renderBanca() {
  const root = document.getElementById('banca-root');
  if (!root) return;

  if (state.feedError) {
    root.innerHTML = `
      <div class="editorial-state" role="alert">
        <h2 class="editorial-state__title">Não foi possível carregar a Banca</h2>
        <p class="editorial-state__text">Verifique sua conexão e tente novamente.</p>
        <button type="button" class="editorial-action-link" data-action="retry-load">Tentar novamente</button>
      </div>
    `;
    return;
  }

  const items = getBancaItems();
  if (items.length === 0) {
    root.innerHTML = `
      <div class="editorial-state">
        <h2 class="editorial-state__title">Banca sem matérias no momento</h2>
        <p class="editorial-state__text">Novas publicações aparecerão na próxima coleta.</p>
      </div>
    `;
    return;
  }

  const topics = getBancaTopics(items);
  if (!topics.includes(state.bancaTopic)) {
    state.bancaTopic = 'Todos';
  }

  const filtersHtml = topics
    .map((topic) => {
      const active = state.bancaTopic === topic;
      return `
        <button
          type="button"
          class="text-filter${active ? ' is-active active' : ''}"
          role="tab"
          aria-selected="${active ? 'true' : 'false'}"
          data-action="filter-banca"
          data-topic="${escapeHtml(topic)}"
        >
          ${escapeHtml(topic)}
        </button>
      `;
    })
    .join('');

  root.innerHTML = `
    <div class="tab-intro">
      <span class="eyebrow tab-intro__eyebrow">Banca</span>
      <p class="tab-intro__subtitle">Outras perspectivas e publicações selecionadas fora dos cadernos fixos.</p>
    </div>
    <div id="banca-filter-bar" class="text-filter-bar" role="tablist" aria-label="Filtrar Banca por tema">${filtersHtml}</div>
    <div id="banca-list-container"></div>
  `;

  renderBancaListOnly();
}

function handleBancaFilterClick(button, topic) {
  state.bancaTopic = topic;

  const bar = document.getElementById('banca-filter-bar');
  if (bar) {
    bar.querySelectorAll('.text-filter').forEach((btn) => {
      const active = btn.dataset.topic === topic;
      btn.classList.toggle('is-active', active);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
  }

  button.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
  renderBancaListOnly();
}

// ---------------------------------------------------------------------------
// Painel de Leituras Salvas (com destaque "✓ Lido" e "Limpar lidos")
// ---------------------------------------------------------------------------

function renderSavedDrawerBody() {
  const body = document.getElementById('saved-drawer-body');
  const subtitle = document.getElementById('saved-drawer-subtitle');
  const clearBtn = document.getElementById('btn-saved-clear');
  const clearReadBtn = document.getElementById('btn-saved-clear-read');
  if (!body) return;

  const items = Array.from(state.savedMap.values()).sort((a, b) =>
    String(b.saved_at || '').localeCompare(String(a.saved_at || ''))
  );
  const readCount = items.filter((it) => isUrlRead(it.url)).length;

  if (subtitle) {
    subtitle.textContent =
      items.length === 1 ? '1 item guardado' : `${items.length} itens guardados`;
  }
  if (clearBtn) {
    clearBtn.hidden = items.length === 0;
  }
  if (clearReadBtn) {
    clearReadBtn.hidden = readCount === 0;
  }

  if (items.length === 0) {
    body.innerHTML = `
      <p class="loading-text">Nenhuma leitura salva. Use o ícone de marca-página em qualquer nota para guardar aqui.</p>
    `;
    return;
  }

  body.innerHTML = items
    .map((item) => {
      const safeUrl = sanitizeUrl(item.url);
      const normUrl = normalizeUrlForRead(safeUrl);
      const read = Boolean(normUrl && state.readUrlSet.has(normUrl));
      const timeLabel = formatRelativeTime(item.published_at || item.saved_at);

      return `
        <article class="saved-item${read ? ' is-read' : ''}" data-item-read-url="${escapeHtml(normUrl)}">
          <div class="saved-item__content">
            <div class="saved-item__meta">
              <span class="saved-item__source">${escapeHtml(item.source || 'O Chronographo')}</span>
              ${timeLabel ? ` · ${escapeHtml(timeLabel)}` : ''}
              ${read ? ` · <span class="saved-item__read-tag">✓ Lido</span>` : ''}
            </div>
            <h3 class="saved-item__title">
              <a href="${escapeHtml(safeUrl)}" data-read-url="${escapeHtml(normUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.title)}</a>
            </h3>
          </div>
          <button
            type="button"
            class="saved-item__remove"
            data-action="remove-saved"
            data-url="${escapeHtml(safeUrl)}"
            aria-label="Remover leitura salva"
            title="Remover"
          >
            ${trashIconSvg()}
          </button>
        </article>
      `;
    })
    .join('');
}

function openSavedDrawer() {
  const drawer = document.getElementById('saved-drawer');
  const backdrop = document.getElementById('saved-backdrop');
  const trigger = document.getElementById('btn-saved-open');
  if (!drawer || !backdrop) return;

  renderSavedDrawerBody();
  drawer.hidden = false;
  backdrop.hidden = false;
  document.body.classList.add('drawer-open');
  if (trigger) trigger.setAttribute('aria-expanded', 'true');

  requestAnimationFrame(() => {
    drawer.classList.add('is-open');
    backdrop.classList.add('is-visible');
  });
}

function closeSavedDrawer() {
  const drawer = document.getElementById('saved-drawer');
  const backdrop = document.getElementById('saved-backdrop');
  const trigger = document.getElementById('btn-saved-open');
  if (!drawer || !backdrop || drawer.hidden) return;

  drawer.classList.remove('is-open');
  backdrop.classList.remove('is-visible');
  document.body.classList.remove('drawer-open');
  if (trigger) trigger.setAttribute('aria-expanded', 'false');

  window.setTimeout(() => {
    drawer.hidden = true;
    backdrop.hidden = true;
  }, 190);
}

// ---------------------------------------------------------------------------
// Navegação entre as 3 Abas
// ---------------------------------------------------------------------------

function setActiveTab(tabName, { scrollTop = true } = {}) {
  const validTabs = ['briefing', 'edicao', 'banca'];
  const next = validTabs.includes(tabName) ? tabName : 'briefing';
  state.activeTab = next;

  for (const tab of validTabs) {
    const panel = document.getElementById(`panel-${tab}`);
    const isActive = tab === next;
    if (panel) {
      panel.hidden = !isActive;
      panel.classList.toggle('is-active', isActive);
    }
  }

  document.querySelectorAll('.desktop-tab').forEach((btn) => {
    const active = btn.dataset.tab === next;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  document.querySelectorAll('.bottom-nav__item').forEach((btn) => {
    const active = btn.dataset.tab === next;
    btn.classList.toggle('is-active', active);
    if (active) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  });

  if (scrollTop && window.scrollY > 80) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  requestAnimationFrame(updateScrollIndicators);
}

// ---------------------------------------------------------------------------
// Carregamento dos JSONs & Masthead
// ---------------------------------------------------------------------------

function updateMastheadMeta() {
  const dateEl = document.getElementById('masthead-date');
  const updatedEl = document.getElementById('masthead-updated');

  if (dateEl) {
    const today = new Date();
    dateEl.textContent = formatFullPortugueseDate(today);
    dateEl.setAttribute('datetime', today.toISOString().slice(0, 10));
  }

  if (updatedEl) {
    const generatedAt = state.feed?.meta?.generated_at || state.briefing?.updated_at;
    if (generatedAt) {
      updatedEl.textContent = formatRelativeTime(generatedAt, { prefix: 'Atualizado' });
    } else if (state.feedError && state.briefingError) {
      updatedEl.textContent = 'Sem conexão com a edição';
    } else {
      updatedEl.textContent = 'Edição pronta';
    }
  }
}

async function fetchJsonNoStore(url) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ao carregar ${url}`);
  }
  return response.json();
}

async function loadEditionData() {
  const loadingMarkup = `<p class="loading-text">Carregando edição…</p>`;
  const briefingRoot = document.getElementById('briefing-root');
  const edicaoRoot = document.getElementById('edicao-root');
  const bancaRoot = document.getElementById('banca-root');

  if (briefingRoot) briefingRoot.innerHTML = loadingMarkup;
  if (edicaoRoot) edicaoRoot.innerHTML = loadingMarkup;
  if (bancaRoot) bancaRoot.innerHTML = loadingMarkup;

  state.briefingError = false;
  state.feedError = false;

  const [briefingRes, feedRes] = await Promise.allSettled([
    fetchJsonNoStore(DATA_URLS.BRIEFING),
    fetchJsonNoStore(DATA_URLS.FEED),
  ]);

  if (briefingRes.status === 'fulfilled') {
    state.briefing = briefingRes.value;
  } else {
    state.briefingError = true;
  }

  if (feedRes.status === 'fulfilled') {
    state.feed = feedRes.value;
    state.visibleCounts.clear();
    state.openSectionId = null;

    for (const sec of state.feed?.sections || []) {
      if (sec.default_open && state.openSectionId === null) {
        state.openSectionId = sec.id;
      }
      state.visibleCounts.set(sec.id, PAGE_SIZE);
    }
  } else {
    state.feedError = true;
  }

  updateMastheadMeta();
  renderBriefing();
  renderEdicao();
  renderBanca();
  updateScrollIndicators();
  initWeather();
}

// ---------------------------------------------------------------------------
// Eventos e Inicialização
// ---------------------------------------------------------------------------

function bindEvents() {
  document.getElementById('btn-theme-toggle')?.addEventListener('click', () => {
    const current = document.documentElement.dataset.theme;
    applyTheme(current === 'dark' ? 'light' : 'dark');
  });

  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
  });

  document.getElementById('btn-saved-open')?.addEventListener('click', openSavedDrawer);
  document.getElementById('btn-saved-close')?.addEventListener('click', closeSavedDrawer);
  document.getElementById('saved-backdrop')?.addEventListener('click', closeSavedDrawer);
  document.getElementById('btn-saved-clear')?.addEventListener('click', clearAllSavedItems);
  document.getElementById('btn-saved-clear-read')?.addEventListener('click', clearReadSavedItems);

  document.getElementById('btn-back-to-top')?.addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeSavedDrawer();
  });

  let scrollRaf = 0;
  const scheduleScrollUpdate = () => {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      updateScrollIndicators();
    });
  };
  window.addEventListener('scroll', scheduleScrollUpdate, { passive: true });
  window.addEventListener('resize', scheduleScrollUpdate, { passive: true });

  // Rastreamento instantâneo de matérias abertas ("Lidas") em clique esquerdo ou do meio
  const handleReadLinkActivation = (event) => {
    const link = event.target.closest('a[data-read-url]');
    if (!link) return;
    const readUrl = link.dataset.readUrl || link.href;
    if (readUrl) {
      markUrlAsRead(readUrl);
    }
    const parentReadUrl = link.dataset.parentReadUrl;
    if (parentReadUrl && parentReadUrl !== readUrl) {
      markUrlAsRead(parentReadUrl);
    }
  };
  document.addEventListener('click', handleReadLinkActivation);
  document.addEventListener('auxclick', (event) => {
    if (event.button === 1) handleReadLinkActivation(event);
  });

  document.addEventListener('click', (event) => {
    const target = event.target.closest('[data-action]');
    if (!target) return;

    const action = target.dataset.action;

    if (action === 'refresh-weather-gps') {
      initWeather({ forceGps: true });
      return;
    }

    if (action === 'toggle-save') {
      toggleSavedItem({
        id: target.dataset.id,
        url: target.dataset.url,
        title: target.dataset.title,
        source: target.dataset.source,
        published_at: target.dataset.published,
      });
      return;
    }

    if (action === 'remove-saved') {
      const url = target.dataset.url;
      if (url && state.savedMap.has(url)) toggleSavedItem({ url });
      return;
    }

    if (action === 'toggle-section') {
      const sectionId = target.dataset.sectionId;
      if (sectionId) handleExclusiveAccordionToggle(sectionId);
      return;
    }

    if (action === 'load-more') {
      const sectionId = target.dataset.sectionId;
      if (!sectionId) return;
      const current = state.visibleCounts.get(sectionId) || PAGE_SIZE;
      state.visibleCounts.set(sectionId, current + PAGE_SIZE);
      if (sectionId === 'nichos') {
        const sec = state.feed?.sections?.find((s) => s.id === 'nichos');
        const listContainer = document.getElementById('nichos-list-container');
        if (sec && listContainer) {
          listContainer.innerHTML = renderSectionStoriesMarkup(sec);
          return;
        }
      }
      updateSectionDom(sectionId);
      return;
    }

    if (action === 'filter-nichos') {
      handleNichosFilterClick(target, target.dataset.topic || 'Todos');
      return;
    }

    if (action === 'filter-banca') {
      handleBancaFilterClick(target, target.dataset.topic || 'Todos');
      return;
    }

    if (action === 'retry-load') {
      loadEditionData();
    }
  });
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading) return;
      reloading = true;
      window.location.reload();
    });

    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('./sw.js', { updateViaCache: 'none' })
        .then((reg) => reg.update().catch(() => {}))
        .catch(() => {});
    });
  }
}

function init() {
  applyTheme(document.documentElement.dataset.theme || 'light', { persist: false });
  loadReadUrls();
  loadSavedItems();
  updateSavedBadge();
  updateMastheadMeta();
  bindEvents();
  setActiveTab('briefing', { scrollTop: false });
  loadEditionData();
  registerServiceWorker();
}

init();
