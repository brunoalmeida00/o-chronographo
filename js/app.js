/**
 * O Chronographo — Aplicação Editorial Estática (Fase 3 · ES Modules)
 * Zero frameworks, zero etapa de build, estética jornalística minimalista.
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
  openSectionId: null, // Accordion exclusivo: no máximo 1 caderno aberto por vez
  visibleCounts: new Map(),
  nichosSubtopic: 'Todos',
  bancaTopic: 'Todos',
  savedMap: new Map(),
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
    return 'Edição concluída — você está preparado para começar o dia.';
  }
  if (id.includes('meio-dia') || id.includes('tarde') || label.includes('meio-dia') || label.includes('tarde')) {
    return 'Edição concluída — você está atualizado para a segunda metade do dia.';
  }
  return 'Edição concluída — você encerra o dia bem informado.';
}

// ---------------------------------------------------------------------------
// Ícones SVG finos (stroke 1.5px)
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

function checkIconSvg() {
  return `
    <svg class="briefing-completion__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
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

// ---------------------------------------------------------------------------
// Persistência: Tema & Leituras Salvas (localStorage)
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

  // 1. Progresso de leitura — ativo apenas na aba Briefing
  const isBriefing = state.activeTab === 'briefing' && Boolean(state.briefing?.items?.length);
  if (progressTrack && progressFill) {
    progressTrack.classList.toggle('is-visible', isBriefing);

    if (isBriefing) {
      const panel = document.getElementById('panel-briefing');
      const rect = panel ? panel.getBoundingClientRect() : null;
      const totalScrollable = Math.max(
        1,
        document.documentElement.scrollHeight - window.innerHeight
      );
      let pct;
      if (document.documentElement.scrollHeight <= window.innerHeight + 40) {
        pct = 100;
      } else if (rect) {
        const scrolled = Math.max(0, window.scrollY);
        pct = Math.min(100, Math.max(0, Math.round((scrolled / totalScrollable) * 100)));
      } else {
        pct = 0;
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

  // 2. Botão "Voltar ao topo" — exclusivo da aba Edição após 450px de rolagem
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
// Componente Editorial de Matéria (Edição & Banca — Zero Cards)
// ---------------------------------------------------------------------------

function renderStory(item, { isLead = false, showTopic = false } = {}) {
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

  const metaHtml = metaParts.join('<span class="story__sep" aria-hidden="true">·</span>');

  return `
    <article class="story${isLead ? ' story--lead' : ''}">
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
        <a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(headline)}</a>
      </h3>

      ${showSummary ? `<p class="story__summary">${escapeHtml(rawSummary)}</p>` : ''}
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
  if (!data || !Array.isArray(data.items) || data.items.length === 0) {
    root.innerHTML = `
      <div class="editorial-state">
        <h2 class="editorial-state__title">Briefing em preparação</h2>
        <p class="editorial-state__text">A próxima síntese será publicada automaticamente antes da janela de leitura.</p>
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
          return `<a class="source-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(src.name || 'Fonte')} <span aria-hidden="true">↗</span></a>`;
        })
        .join('<span class="source-sep" aria-hidden="true">·</span>');

      const titleMarkup =
        primaryUrl !== '#'
          ? `<a href="${escapeHtml(primaryUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.title || '')}</a>`
          : escapeHtml(item.title || '');

      return `
        <li class="briefing-item">
          <div class="briefing-item__num" aria-hidden="true">${num}</div>
          <div class="briefing-item__content">
            <div class="briefing-item__top">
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

  const completionText = getCompletionMessage(data);
  const fallbackNote =
    data.ai_generated === false
      ? `<p class="briefing-colophon">Síntese automática em modo de contingência.</p>`
      : '';

  root.innerHTML = `
    <div class="briefing-header">
      <div class="briefing-header__edition">
        <span class="eyebrow">${escapeHtml(editionLabel)}</span>
        ${closingTime ? `<span class="masthead__sep" aria-hidden="true">·</span><time class="briefing-header__time" datetime="${escapeHtml(data.updated_at || '')}">${escapeHtml(closingTime)}</time>` : ''}
      </div>
      <span id="briefing-progress-label" class="briefing-progress-label" aria-live="off">0% lido</span>
    </div>

    <blockquote class="epigraph">
      <p class="epigraph__quote">“${escapeHtml(epigraph.text)}”</p>
      <cite class="epigraph__author">${escapeHtml(epigraph.author)}</cite>
    </blockquote>

    ${cleanLead ? `<p class="briefing-lead">${escapeHtml(cleanLead)}</p>` : ''}

    <ol class="briefing-list">
      ${itemsHtml}
    </ol>

    <div id="briefing-completion" class="briefing-completion">
      ${checkIconSvg()}
      <p class="briefing-completion__text">${escapeHtml(completionText)}</p>
    </div>

    ${fallbackNote}
  `;

  updateScrollIndicators();
}

// ---------------------------------------------------------------------------
// Aba 2 — Edição (Accordion Exclusivo + Hierarquia Editorial)
// ---------------------------------------------------------------------------

function getNichosTopics(section) {
  const topics = new Set(DEFAULT_NICHOS_TOPICS);
  for (const item of section.items || []) {
    if (item.subtopic) topics.add(item.subtopic);
  }
  return ['Todos', ...Array.from(topics)];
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
    const links = topics
      .map((topic) => {
        const active = state.nichosSubtopic === topic;
        return `
          <button
            type="button"
            class="text-filter${active ? ' is-active' : ''}"
            data-action="filter-nichos"
            data-topic="${escapeHtml(topic)}"
            aria-pressed="${active ? 'true' : 'false'}"
          >
            ${escapeHtml(topic)}
          </button>
        `;
      })
      .join('');
    subfilterHtml = `<div class="text-filter-bar" role="group" aria-label="Filtrar subtemas de Nichos">${links}</div>`;
  }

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

  return `${subfilterHtml}${listHtml}${paginationHtml}`;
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
      const totalCount = Array.isArray(section.items) ? section.items.length : 0;
      const countText = totalCount === 1 ? '1 nota' : `${totalCount} notas`;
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
            <h2 class="section-block__title">${escapeHtml(section.title || section.id)}</h2>
            <span class="section-block__right">
              <span class="section-block__count">${countText}</span>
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

  root.innerHTML = `<div class="sections-list">${html}</div>`;
}

function handleExclusiveAccordionToggle(sectionId) {
  const wasOpen = state.openSectionId === sectionId;
  const previousId = state.openSectionId;

  state.openSectionId = wasOpen ? null : sectionId;

  // Fecha o caderno anterior (accordion exclusivo)
  if (previousId && previousId !== sectionId) {
    updateSectionDom(previousId);
  }

  // Abre/fecha o caderno clicado
  updateSectionDom(sectionId);

  // Se o caderno recém-aberto ficou fora da área visível superior (ex.: no mobile), rola suavemente até ele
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
    if (isOpen) {
      body.innerHTML = renderSectionBody(section);
    } else {
      body.innerHTML = '';
    }
  }
}

// ---------------------------------------------------------------------------
// Aba 3 — Banca (Grade Editorial de 2 Colunas)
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
    root.innerHTML = `
      <div class="editorial-state" role="alert">
        <h2 class="editorial-state__title">Não foi possível carregar a Banca</h2>
        <p class="editorial-state__text">Verifique sua conexão e tente novamente.</p>
        <button type="button" class="editorial-action-link" data-action="retry-load">Tentar novamente</button>
      </div>
    `;
    return;
  }

  const items = state.feed?.banca?.items;
  if (!Array.isArray(items) || items.length === 0) {
    root.innerHTML = `
      <div class="editorial-state">
        <h2 class="editorial-state__title">Banca sem matérias no momento</h2>
        <p class="editorial-state__text">Novos veículos externos aparecerão na próxima coleta.</p>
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

  const filtersHtml = topics
    .map((topic) => {
      const active = state.bancaTopic === topic;
      return `
        <button
          type="button"
          class="text-filter${active ? ' is-active' : ''}"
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
      ? `<p class="loading-text">Nenhuma matéria encontrada neste tema.</p>`
      : `<div class="banca-grid">${filtered.map((item) => renderStory(item, { showTopic: true })).join('')}</div>`;

  root.innerHTML = `
    <div class="banca-intro">
      <span class="eyebrow banca-intro__eyebrow">Banca Aberta</span>
      <p class="banca-intro__subtitle">Descoberta em veículos complementares fora dos cadernos fixos.</p>
    </div>
    <div class="text-filter-bar" role="group" aria-label="Filtrar Banca por tema">${filtersHtml}</div>
    ${gridHtml}
  `;
}

// ---------------------------------------------------------------------------
// Painel de Leituras Salvas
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
      items.length === 1 ? '1 item guardado' : `${items.length} itens guardados`;
  }
  if (clearBtn) {
    clearBtn.hidden = items.length === 0;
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
}

// ---------------------------------------------------------------------------
// Eventos e Inicialização
// ---------------------------------------------------------------------------

function bindEvents() {
  // Troca de tema
  document.getElementById('btn-theme-toggle')?.addEventListener('click', () => {
    const current = document.documentElement.dataset.theme;
    applyTheme(current === 'dark' ? 'light' : 'dark');
  });

  // Navegação entre abas
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
  });

  // Painel de salvos
  document.getElementById('btn-saved-open')?.addEventListener('click', openSavedDrawer);
  document.getElementById('btn-saved-close')?.addEventListener('click', closeSavedDrawer);
  document.getElementById('saved-backdrop')?.addEventListener('click', closeSavedDrawer);
  document.getElementById('btn-saved-clear')?.addEventListener('click', clearAllSavedItems);

  // Botão Voltar ao topo (Edição)
  document.getElementById('btn-back-to-top')?.addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeSavedDrawer();
  });

  // Scroll & resize para progresso de leitura e botão voltar ao topo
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

  // Delegação de eventos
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
      updateSectionDom(sectionId);
      return;
    }

    if (action === 'filter-nichos') {
      state.nichosSubtopic = target.dataset.topic || 'Todos';
      state.visibleCounts.set('nichos', PAGE_SIZE);
      updateSectionDom('nichos');
      return;
    }

    if (action === 'filter-banca') {
      state.bancaTopic = target.dataset.topic || 'Todos';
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
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
}

function init() {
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
