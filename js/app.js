/**
 * O Chronographo — Aplicação Editorial Estática (ES Modules)
 * Zero frameworks, zero etapa de build, compatível com GitHub Pages e PWA.
 */

const STORAGE_KEYS = {
  THEME: 'chronographo_theme',
  SAVED: 'chronographo_saved_v1',
};

const DATA_URLS = {
  BRIEFING: './data/briefing.json',
  FEED: './data/feed.json',
};

const PAGE_SIZE = 5;
const DEFAULT_NICHOS_TOPICS = ['Relojoaria', 'Perfumaria', 'Música Eletrônica'];

const state = {
  activeTab: 'briefing',
  briefing: null,
  briefingError: false,
  feed: null,
  feedError: false,
  openSections: new Set(),
  visibleCounts: new Map(),
  nichosSubtopic: 'Todos',
  bancaTopic: 'Todos',
  savedMap: new Map(), // key: url -> { id, url, title, source, published_at, saved_at }
  toastTimer: null,
};

// ---------------------------------------------------------------------------
// Utilitários de segurança, datas e formatação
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

  const now = new Date();
  const diffMs = now.getTime() - target.getTime();
  const diffMin = Math.floor(diffMs / 60000);

  let label;
  if (diffMin < 1) {
    label = prefix ? `${prefix} agora` : 'agora';
  } else if (diffMin < 60) {
    label = prefix ? `${prefix} há ${diffMin} min` : `há ${diffMin} min`;
  } else {
    const diffHours = Math.floor(diffMin / 60);
    if (diffHours < 24) {
      label = prefix ? `${prefix} há ${diffHours}h` : `há ${diffHours}h`;
    } else {
      const diffDays = Math.floor(diffHours / 24);
      if (diffDays === 1) {
        label = prefix ? `${prefix} ontem` : 'ontem';
      } else {
        label = prefix ? `${prefix} há ${diffDays}d` : `há ${diffDays}d`;
      }
    }
  }
  return label;
}

function formatClosingTime(isoString) {
  if (!isoString) return '';
  const dt = new Date(isoString);
  if (Number.isNaN(dt.getTime())) return '';

  const timeParts = new Intl.DateTimeFormat('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'America/Sao_Paulo',
  }).format(dt);

  return `Fechamento às ${timeParts.replace(':', 'h')}`;
}

// ---------------------------------------------------------------------------
// Ícones SVG inline reutilizáveis
// ---------------------------------------------------------------------------

function bookmarkIconSvg() {
  return `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/>
    </svg>
  `;
}

function chevronDownSvg() {
  return `
    <svg class="section-accordion__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="6 9 12 15 18 9"/>
    </svg>
  `;
}

function externalArrowSvg() {
  return `
    <svg class="source-pill__arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <line x1="7" y1="17" x2="17" y2="7"/>
      <polyline points="7 7 17 7 17 17"/>
    </svg>
  `;
}

function trashIconSvg() {
  return `
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="3 6 5 6 21 6"/>
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
      <path d="M10 11v6M14 11v6"/>
      <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>
    </svg>
  `;
}

// ---------------------------------------------------------------------------
// Persistência: Tema & Matérias Salvas (localStorage)
// ---------------------------------------------------------------------------

function applyTheme(theme, { persist = true } = {}) {
  const resolved = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = resolved;

  const metaTheme = document.getElementById('meta-theme-color');
  if (metaTheme) {
    metaTheme.setAttribute('content', resolved === 'dark' ? '#0B121E' : '#152238');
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
      // Ignora erro de quota/privacidade
    }
  }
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
    const list = Array.from(state.savedMap.values());
    localStorage.setItem(STORAGE_KEYS.SAVED, JSON.stringify(list));
  } catch {
    // Ignora erro de armazenamento
  }
}

function updateSavedBadge() {
  const badge = document.getElementById('saved-count-badge');
  const count = state.savedMap.size;
  if (!badge) return;

  badge.textContent = String(count);
  badge.hidden = count === 0;
}

function syncBookmarkButtonsForUrl(url, isSaved) {
  const buttons = document.querySelectorAll('.bookmark-btn[data-url]');
  for (const btn of buttons) {
    if (btn.dataset.url === url) {
      btn.classList.toggle('is-saved', isSaved);
      btn.setAttribute('aria-pressed', String(isSaved));
      btn.setAttribute('aria-label', isSaved ? 'Remover dos salvos' : 'Salvar matéria');
      btn.setAttribute('title', isSaved ? 'Remover dos salvos' : 'Salvar matéria');
    }
  }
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
    showToast('Salva para ler depois');
  }
}

function clearAllSavedItems() {
  if (state.savedMap.size === 0) return;
  const urls = Array.from(state.savedMap.keys());
  state.savedMap.clear();
  persistSavedItems();
  updateSavedBadge();
  for (const url of urls) {
    syncBookmarkButtonsForUrl(url, false);
  }
  renderSavedDrawerBody();
  showToast('Lista de salvos limpa');
}

function showToast(message) {
  const toast = document.getElementById('toast');
  if (!toast) return;

  if (state.toastTimer) {
    clearTimeout(state.toastTimer);
  }
  toast.textContent = message;
  toast.hidden = false;

  requestAnimationFrame(() => {
    toast.classList.add('is-visible');
  });

  state.toastTimer = window.setTimeout(() => {
    toast.classList.remove('is-visible');
    window.setTimeout(() => {
      toast.hidden = true;
    }, 200);
  }, 2100);
}

// ---------------------------------------------------------------------------
// Skeleton Loaders & Estados de Erro
// ---------------------------------------------------------------------------

function renderSkeletons(count = 4) {
  const cards = Array.from({ length: count }, () => `
    <div class="skeleton-card" aria-hidden="true">
      <div class="skeleton-line skeleton-line--short"></div>
      <div class="skeleton-line skeleton-line--title"></div>
      <div class="skeleton-line"></div>
      <div class="skeleton-line skeleton-line--med"></div>
    </div>
  `).join('');

  return `<div class="skeleton-stack" aria-busy="true" aria-label="Carregando conteúdo">${cards}</div>`;
}

function renderErrorState(title, message) {
  return `
    <div class="error-state" role="alert">
      <h2 class="error-state__title">${escapeHtml(title)}</h2>
      <p class="error-state__text">${escapeHtml(message)}</p>
      <button type="button" class="retry-btn" data-action="retry-load">Tentar novamente</button>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Componente de Card de Notícia (Edição & Banca)
// ---------------------------------------------------------------------------

function renderNewsCard(item, { showTopicTag = false } = {}) {
  const safeUrl = sanitizeUrl(item.url);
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

  const tags = [];
  if (showTopicTag && item.subtopic) {
    tags.push(`<span class="micro-tag micro-tag--topic">${escapeHtml(item.subtopic)}</span>`);
  }
  if (item.boosted) {
    tags.push(`<span class="micro-tag micro-tag--boost">Destaque</span>`);
  }
  if (isEnglish) {
    tags.push(
      `<span class="micro-tag micro-tag--lang">${wasTranslated ? 'Traduzido' : 'EN'}</span>`
    );
  }

  return `
    <article class="news-card${item.boosted ? ' news-card--boosted' : ''}">
      <div class="news-card__top">
        <div class="news-card__meta">
          <span class="news-card__source">${escapeHtml(item.source || 'Fonte')}</span>
          ${relTime ? `<span class="news-card__dot" aria-hidden="true">·</span><time class="news-card__time" datetime="${escapeHtml(item.published_at || '')}">${escapeHtml(relTime)}</time>` : ''}
          ${tags.join('')}
        </div>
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

      <h3 class="news-card__title">
        <a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(headline)}</a>
      </h3>

      ${showSummary ? `<p class="news-card__summary">${escapeHtml(rawSummary)}</p>` : ''}
    </article>
  `;
}

// ---------------------------------------------------------------------------
// Aba 1 — Briefing Editorial
// ---------------------------------------------------------------------------

function renderBriefing() {
  const root = document.getElementById('briefing-root');
  if (!root) return;

  if (state.briefingError) {
    root.innerHTML = renderErrorState(
      'Não foi possível carregar o Briefing',
      'Verifique sua conexão e tente atualizar a edição.'
    );
    return;
  }

  const data = state.briefing;
  if (!data || !Array.isArray(data.items) || data.items.length === 0) {
    root.innerHTML = `
      <div class="empty-state">
        <h2 class="empty-state__title">Briefing em preparação</h2>
        <p class="empty-state__text">A próxima síntese editorial será publicada automaticamente na janela da edição.</p>
      </div>
    `;
    return;
  }

  const editionLabel = data.edition_label || 'Edição do Dia';
  const closingTime = formatClosingTime(data.updated_at);
  // Remove sufixo técnico caso venha do modo fallback para manter a leitura elegante
  const cleanLead = (data.lead || '').replace(/\s*\(modo fallback sem IA\)\.?$/i, '.').trim();

  const itemsHtml = data.items
    .map((item, idx) => {
      const num = String(idx + 1).padStart(2, '0');
      const sources = Array.isArray(item.sources) ? item.sources : [];
      const primarySource = sources[0] || null;
      const primaryUrl = primarySource ? sanitizeUrl(primarySource.url) : '#';
      const isSaved = primaryUrl !== '#' && state.savedMap.has(primaryUrl);

      const sourcesHtml = sources
        .map((src) => {
          const href = sanitizeUrl(src.url);
          return `
            <a class="source-pill" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">
              <span>${escapeHtml(src.name || 'Fonte')}</span>
              ${externalArrowSvg()}
            </a>
          `;
        })
        .join('');

      const titleMarkup =
        primaryUrl !== '#'
          ? `<a href="${escapeHtml(primaryUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.title || '')}</a>`
          : escapeHtml(item.title || '');

      return `
        <li class="briefing-item">
          <div class="briefing-item__num" aria-hidden="true">${num}</div>
          <div class="briefing-item__content">
            <div class="briefing-item__header">
              <span class="briefing-item__category">${escapeHtml(item.category || 'Destaque')}</span>
              ${
                primaryUrl !== '#'
                  ? `
                    <button
                      type="button"
                      class="bookmark-btn${isSaved ? ' is-saved' : ''}"
                      data-action="toggle-save"
                      data-id="${escapeHtml(primaryUrl)}"
                      data-url="${escapeHtml(primaryUrl)}"
                      data-title="${escapeHtml(item.title || '')}"
                      data-source="${escapeHtml(primarySource?.name || 'Briefing')}"
                      data-published="${escapeHtml(data.updated_at || '')}"
                      aria-pressed="${isSaved ? 'true' : 'false'}"
                      aria-label="${isSaved ? 'Remover dos salvos' : 'Salvar matéria'}"
                      title="${isSaved ? 'Remover dos salvos' : 'Salvar matéria'}"
                    >
                      ${bookmarkIconSvg()}
                    </button>
                  `
                  : ''
              }
            </div>
            <h2 class="briefing-item__title">${titleMarkup}</h2>
            ${item.summary ? `<p class="briefing-item__summary">${escapeHtml(item.summary)}</p>` : ''}
            ${sourcesHtml ? `<div class="briefing-item__sources">${sourcesHtml}</div>` : ''}
          </div>
        </li>
      `;
    })
    .join('');

  const fallbackNote =
    data.ai_generated === false
      ? `<p class="briefing-colophon">Síntese automática em modo de contingência</p>`
      : '';

  root.innerHTML = `
    <article class="briefing-hero">
      <div class="briefing-hero__meta">
        <span class="edition-badge">${escapeHtml(editionLabel)}</span>
        ${closingTime ? `<time class="briefing-hero__time" datetime="${escapeHtml(data.updated_at || '')}">${escapeHtml(closingTime)}</time>` : ''}
      </div>
      ${cleanLead ? `<p class="briefing-hero__lead">${escapeHtml(cleanLead)}</p>` : ''}
    </article>

    <ol class="briefing-list">
      ${itemsHtml}
    </ol>

    ${fallbackNote}
  `;
}

// ---------------------------------------------------------------------------
// Aba 2 — Edição (5 Cadernos Recolhíveis)
// ---------------------------------------------------------------------------

function getNichosTopics(section) {
  const found = new Set(DEFAULT_NICHOS_TOPICS);
  for (const item of section.items || []) {
    if (item.subtopic) found.add(item.subtopic);
  }
  return ['Todos', ...Array.from(found)];
}

function getFilteredSectionItems(section) {
  const items = Array.isArray(section.items) ? section.items : [];
  if (section.id === 'nichos' && state.nichosSubtopic !== 'Todos') {
    return items.filter((it) => it.subtopic === state.nichosSubtopic);
  }
  return items;
}

function renderSectionBody(section) {
  const isNichos = section.id === 'nichos';
  const filteredItems = getFilteredSectionItems(section);
  const visibleLimit = state.visibleCounts.get(section.id) || PAGE_SIZE;
  const visibleItems = filteredItems.slice(0, visibleLimit);
  const remaining = filteredItems.length - visibleItems.length;

  let subfilterHtml = '';
  if (isNichos) {
    const topics = getNichosTopics(section);
    const pills = topics
      .map((topic) => {
        const active = state.nichosSubtopic === topic;
        return `
          <button
            type="button"
            class="filter-pill${active ? ' is-active' : ''}"
            data-action="filter-nichos"
            data-topic="${escapeHtml(topic)}"
            aria-pressed="${active ? 'true' : 'false'}"
          >
            ${escapeHtml(topic)}
          </button>
        `;
      })
      .join('');
    subfilterHtml = `<div class="filter-bar" role="group" aria-label="Filtrar subtemas de Nichos">${pills}</div>`;
  }

  let cardsHtml = '';
  if (visibleItems.length === 0) {
    cardsHtml = `
      <div class="empty-state">
        <p class="empty-state__text">Nenhuma matéria recente encontrada neste recorte.</p>
      </div>
    `;
  } else {
    cardsHtml = `
      <div class="section-cards">
        ${visibleItems
          .map((item) =>
            renderNewsCard(item, {
              showTopicTag: isNichos && state.nichosSubtopic === 'Todos',
            })
          )
          .join('')}
      </div>
    `;
  }

  let loadMoreHtml = '';
  if (remaining > 0) {
    const nextBatch = Math.min(PAGE_SIZE, remaining);
    loadMoreHtml = `
      <div class="section-footer">
        <button
          type="button"
          class="load-more-btn"
          data-action="load-more"
          data-section-id="${escapeHtml(section.id)}"
        >
          Ver mais (+${nextBatch})
        </button>
      </div>
    `;
  }

  return `${subfilterHtml}${cardsHtml}${loadMoreHtml}`;
}

function renderEdicao() {
  const root = document.getElementById('edicao-root');
  if (!root) return;

  if (state.feedError) {
    root.innerHTML = renderErrorState(
      'Não foi possível carregar os cadernos',
      'Verifique sua conexão e tente novamente.'
    );
    return;
  }

  const sections = state.feed?.sections;
  if (!Array.isArray(sections) || sections.length === 0) {
    root.innerHTML = `
      <div class="empty-state">
        <h2 class="empty-state__title">Edição sem matérias no momento</h2>
        <p class="empty-state__text">Os cadernos serão preenchidos na próxima coleta automática.</p>
      </div>
    `;
    return;
  }

  const html = sections
    .map((section) => {
      const isOpen = state.openSections.has(section.id);
      const totalCount = Array.isArray(section.items) ? section.items.length : 0;
      const bodyId = `section-body-${section.id}`;

      return `
        <section class="section-accordion${isOpen ? ' is-open' : ''}" data-section-id="${escapeHtml(section.id)}">
          <button
            type="button"
            class="section-accordion__trigger"
            data-action="toggle-section"
            data-section-id="${escapeHtml(section.id)}"
            aria-expanded="${isOpen ? 'true' : 'false'}"
            aria-controls="${escapeHtml(bodyId)}"
          >
            <span class="section-accordion__title-wrap">
              <span class="section-accordion__marker" aria-hidden="true"></span>
              <h2 class="section-accordion__title">${escapeHtml(section.title || section.id)}</h2>
            </span>
            <span class="section-accordion__right">
              <span class="section-accordion__count" aria-label="${totalCount} matérias">${totalCount}</span>
              ${chevronDownSvg()}
            </span>
          </button>
          <div id="${escapeHtml(bodyId)}" class="section-accordion__body"${isOpen ? '' : ' hidden'}>
            ${isOpen ? renderSectionBody(section) : ''}
          </div>
        </section>
      `;
    })
    .join('');

  root.innerHTML = `<div class="sections-stack">${html}</div>`;
}

function rerenderSingleSection(sectionId) {
  const section = state.feed?.sections?.find((s) => s.id === sectionId);
  if (!section) return;

  const container = document.querySelector(`.section-accordion[data-section-id="${CSS.escape(sectionId)}"]`);
  if (!container) return;

  const isOpen = state.openSections.has(sectionId);
  container.classList.toggle('is-open', isOpen);

  const trigger = container.querySelector('.section-accordion__trigger');
  const body = container.querySelector('.section-accordion__body');
  if (trigger) trigger.setAttribute('aria-expanded', String(isOpen));
  if (body) {
    body.hidden = !isOpen;
    if (isOpen) {
      body.innerHTML = renderSectionBody(section);
    }
  }
}

// ---------------------------------------------------------------------------
// Aba 3 — Banca (Descoberta Dinâmica)
// ---------------------------------------------------------------------------

function getBancaTopics(items) {
  const preferredOrder = [
    'Política',
    'Economia',
    'Negócios',
    'Tecnologia',
    'Ciência',
    'Relojoaria',
    'Perfumaria',
    'Música Eletrônica',
  ];
  const present = new Set(items.map((it) => it.subtopic).filter(Boolean));
  const ordered = preferredOrder.filter((t) => present.has(t));
  for (const t of present) {
    if (!ordered.includes(t)) ordered.push(t);
  }
  return ['Todos', ...ordered];
}

function renderBanca() {
  const root = document.getElementById('banca-root');
  if (!root) return;

  if (state.feedError) {
    root.innerHTML = renderErrorState(
      'Não foi possível carregar a Banca',
      'Verifique sua conexão e tente novamente.'
    );
    return;
  }

  const items = state.feed?.banca?.items;
  if (!Array.isArray(items) || items.length === 0) {
    root.innerHTML = `
      <div class="empty-state">
        <h2 class="empty-state__title">Banca vazia no momento</h2>
        <p class="empty-state__text">Novos veículos externos aparecerão na próxima atualização.</p>
      </div>
    `;
    return;
  }

  const topics = getBancaTopics(items);
  if (!topics.includes(state.bancaTopic)) {
    state.bancaTopic = 'Todos';
  }

  const filtered =
    state.bancaTopic === 'Todos'
      ? items
      : items.filter((it) => it.subtopic === state.bancaTopic);

  const pillsHtml = topics
    .map((topic) => {
      const active = state.bancaTopic === topic;
      return `
        <button
          type="button"
          class="filter-pill${active ? ' is-active' : ''}"
          data-action="filter-banca"
          data-topic="${escapeHtml(topic)}"
          aria-pressed="${active ? 'true' : 'false'}"
        >
          ${escapeHtml(topic)}
        </button>
      `;
    })
    .join('');

  const gridHtml =
    filtered.length === 0
      ? `<div class="empty-state"><p class="empty-state__text">Nenhuma matéria encontrada neste tema.</p></div>`
      : `<div class="banca-grid">${filtered.map((item) => renderNewsCard(item, { showTopicTag: true })).join('')}</div>`;

  root.innerHTML = `
    <div class="banca-header">
      <h2 class="banca-header__title">Banca Aberta</h2>
      <p class="banca-header__subtitle">Descoberta contínua em veículos complementares fora dos cadernos fixos.</p>
    </div>
    <div class="filter-bar" role="group" aria-label="Filtrar Banca por tema">${pillsHtml}</div>
    ${gridHtml}
  `;
}

// ---------------------------------------------------------------------------
// Painel Lateral / Bottom-Sheet de Matérias Salvas
// ---------------------------------------------------------------------------

function renderSavedDrawerBody() {
  const body = document.getElementById('saved-drawer-body');
  const subtitle = document.getElementById('saved-drawer-subtitle');
  const clearBtn = document.getElementById('btn-saved-clear');
  if (!body) return;

  const items = Array.from(state.savedMap.values()).sort((a, b) =>
    String(b.saved_at || '').localeCompare(String(a.saved_at || ''))
  );

  if (subtitle) {
    subtitle.textContent =
      items.length === 1
        ? '1 matéria guardada neste dispositivo'
        : `${items.length} matérias guardadas neste dispositivo`;
  }

  if (clearBtn) {
    clearBtn.hidden = items.length === 0;
  }

  if (items.length === 0) {
    body.innerHTML = `
      <div class="empty-state">
        <h3 class="empty-state__title">Nenhuma leitura salva</h3>
        <p class="empty-state__text">Toque no ícone de marca-página em qualquer notícia para guardar aqui.</p>
      </div>
    `;
    return;
  }

  body.innerHTML = items
    .map((item) => {
      const safeUrl = sanitizeUrl(item.url);
      const timeLabel = formatRelativeTime(item.published_at || item.saved_at);
      return `
        <article class="saved-item">
          <div class="saved-item__content">
            <div class="saved-item__meta">
              <span class="saved-item__source">${escapeHtml(item.source || 'O Chronographo')}</span>
              ${timeLabel ? ` · ${escapeHtml(timeLabel)}` : ''}
            </div>
            <h3 class="saved-item__title">
              <a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.title)}</a>
            </h3>
          </div>
          <button
            type="button"
            class="saved-item__remove"
            data-action="remove-saved"
            data-url="${escapeHtml(safeUrl)}"
            aria-label="Remover matéria salva"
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
  }, 240);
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

  if (scrollTop && window.scrollY > 120) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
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
  const briefingRoot = document.getElementById('briefing-root');
  const edicaoRoot = document.getElementById('edicao-root');
  const bancaRoot = document.getElementById('banca-root');

  if (briefingRoot) briefingRoot.innerHTML = renderSkeletons(4);
  if (edicaoRoot) edicaoRoot.innerHTML = renderSkeletons(4);
  if (bancaRoot) bancaRoot.innerHTML = renderSkeletons(4);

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
    state.openSections.clear();
    state.visibleCounts.clear();

    for (const sec of state.feed?.sections || []) {
      if (sec.default_open) {
        state.openSections.add(sec.id);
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
}

// ---------------------------------------------------------------------------
// Eventos e Inicialização
// ---------------------------------------------------------------------------

function bindEvents() {
  // Troca de tema
  const themeBtn = document.getElementById('btn-theme-toggle');
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const current = document.documentElement.dataset.theme;
      applyTheme(current === 'dark' ? 'light' : 'dark');
    });
  }

  // Navegação por abas (Desktop + Mobile)
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setActiveTab(btn.dataset.tab);
    });
  });

  // Painel de salvos
  document.getElementById('btn-saved-open')?.addEventListener('click', openSavedDrawer);
  document.getElementById('btn-saved-close')?.addEventListener('click', closeSavedDrawer);
  document.getElementById('saved-backdrop')?.addEventListener('click', closeSavedDrawer);
  document.getElementById('btn-saved-clear')?.addEventListener('click', clearAllSavedItems);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeSavedDrawer();
    }
  });

  // Delegação de eventos no conteúdo principal e no drawer
  document.addEventListener('click', (event) => {
    const target = event.target.closest('[data-action]');
    if (!target) return;

    const action = target.dataset.action;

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
      if (url && state.savedMap.has(url)) {
        toggleSavedItem({ url });
      }
      return;
    }

    if (action === 'toggle-section') {
      const sectionId = target.dataset.sectionId;
      if (!sectionId) return;
      if (state.openSections.has(sectionId)) {
        state.openSections.delete(sectionId);
      } else {
        state.openSections.add(sectionId);
      }
      rerenderSingleSection(sectionId);
      return;
    }

    if (action === 'load-more') {
      const sectionId = target.dataset.sectionId;
      if (!sectionId) return;
      const current = state.visibleCounts.get(sectionId) || PAGE_SIZE;
      state.visibleCounts.set(sectionId, current + PAGE_SIZE);
      rerenderSingleSection(sectionId);
      return;
    }

    if (action === 'filter-nichos') {
      const topic = target.dataset.topic || 'Todos';
      state.nichosSubtopic = topic;
      state.visibleCounts.set('nichos', PAGE_SIZE);
      rerenderSingleSection('nichos');
      return;
    }

    if (action === 'filter-banca') {
      const topic = target.dataset.topic || 'Todos';
      state.bancaTopic = topic;
      renderBanca();
      return;
    }

    if (action === 'retry-load') {
      loadEditionData();
    }
  });
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        // Falha silenciosa caso navegador restrinja SW em ambiente local
      });
    });
  }
}

function init() {
  // Sincroniza labels do tema já aplicado no <head>
  applyTheme(document.documentElement.dataset.theme || 'light', { persist: false });
  loadSavedItems();
  updateSavedBadge();
  updateMastheadMeta();
  bindEvents();
  setActiveTab('briefing', { scrollTop: false });
  loadEditionData();
  registerServiceWorker();
}

init();
