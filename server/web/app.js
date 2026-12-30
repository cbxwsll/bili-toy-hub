/* TOY // HUB — single-page console (vanilla JS, no dependencies).
   Toy Hub API calls use URLs relative to the current page directory, so they
   work under a reverse-proxy prefix. Site-account (chat-app) auth calls
   intentionally use the absolute site-root paths /api/auth/register,
   /api/auth/login and /api/auth/logout.
   All API calls are same-origin with credentials: 'same-origin'.
   All user-provided text is escaped before it reaches innerHTML. */
(() => {
  'use strict';

  const TABS = ['toys', 'overview', 'favorites', 'cloud', 'account', 'support'];
  const TOY_PAGE_SIZE = 24;
  const TOY_CATEGORY_LABELS = {
    ALL: '全部',
    GAME: '游戏',
    INTERACTIVE_PLAY: '互动玩法',
    TOOL: '工具',
    TEST: '测试',
    GUIDE: '攻略',
    COLLECTION: '合集',
    OTHER: '其他',
  };
  const SUPPORT_FALLBACK = {
    webpage: 'https://skylin.xin/',
    project_url: 'https://github.com/cbxwsll/bili-toy-hub',
    bilibili: 'https://space.bilibili.com/3493273855330891/',
    message: '关注、点赞、投币、收藏都只是支持，不是使用条件。',
  };
  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

  const state = {
    conn: 'loading',
    // Site (chat-app) session token kept only in memory after an in-page login;
    // it is never persisted. Page reloads fall back to the skylin_sso cookie.
    ssoToken: null,
    user: null,
    biliLinks: [],
    authKind: null,
    favorites: [],
    favoritesCount: 0,
    cloud: [],
    cloudCount: 0,
    stats: null,
    health: null,
    support: { ...SUPPORT_FALLBACK },
    tab: 'toys',
    authMode: 'login',
    modal: null,
    toys: {
      mode: 'category',
      category: 'ALL',
      keyword: '',
      page: 1,
      total: 0,
      hasMore: false,
      items: [],
      loading: false,
      loaded: false,
      error: '',
      editionNo: null,
    },
  };

  let authBusy = false;
  let toastTimer = null;
  let favoritesSeq = 0;
  let cloudSeq = 0;
  let toysSeq = 0;
  const loadState = { favorites: false, cloud: false };

  // ---------------------------------------------------------------- helpers
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ESC_MAP[ch]);
  }

  function icon(name) {
    return `<svg class="icon" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  }

  /** Only allow http(s) and site-relative URLs into href/src attributes.
      Relative references ("./", "x/y", "#...") resolve against the current
      document, so they keep working under a reverse-proxy URL prefix. */
  function safeUrl(value) {
    if (typeof value !== 'string') return '';
    const raw = value.trim();
    if (!raw) return '';
    if (raw.startsWith('//')) {
      try {
        return new URL(`https:${raw}`).href;
      } catch (err) {
        return '';
      }
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
      // Explicit scheme: only http(s) is allowed (javascript:, data: ... rejected).
      try {
        const url = new URL(raw);
        return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
      } catch (err) {
        return '';
      }
    }
    try {
      const url = new URL(raw, window.location.href);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
    } catch (err) {
      return '';
    }
  }

  /** Support links must never point back at this page ("原地传送"). */
  function nonSelfUrl(value) {
    const safe = safeUrl(value);
    if (!safe) return '';
    try {
      const target = new URL(safe);
      const here = new URL(window.location.href);
      const samePath = target.pathname.replace(/\/+$/, '') === here.pathname.replace(/\/+$/, '');
      if (target.origin === here.origin && samePath && !target.search && !target.hash) {
        return '';
      }
    } catch (err) {
      return '';
    }
    return safe;
  }

  /** The web runner path returned by /api/toys (relative to the site root). */
  function toyPlayHref(toy) {
    const raw = toy && typeof toy.play_path === 'string' ? toy.play_path.trim() : '';
    return /^play\/[A-Za-z0-9_.%-]+\/[0-9]+-v[0-9]+\/$/.test(raw) ? raw : '';
  }

  /** Build a web-runner path for a favorite that has a saved version. */
  function favoritePlayHref(url, version, toyId) {
    const safe = safeUrl(url);
    const number = Number(version) || 0;
    if (!safe || !toyId || number <= 0) return '';
    let path = '';
    try {
      path = new URL(safe).pathname;
    } catch (err) {
      return '';
    }
    const match = path.match(/\/toy\/([^/]+)\//);
    if (!match) return '';
    let slug = '';
    try {
      slug = decodeURIComponent(match[1]);
    } catch (err) {
      return '';
    }
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(slug)) return '';
    return `play/${encodeURIComponent(slug)}/${encodeURIComponent(toyId)}-v${number}/`;
  }

  /** API paths are relative to the current page directory (prefix-safe under e.g.
      https://host/project/toy-hub/). Leading slashes are stripped on purpose. */
  function apiUrl(path) {
    return String(path).replace(/^\/+/, '');
  }

  function initialOf(value) {
    const chars = Array.from(String(value == null ? '' : value).trim());
    if (!chars.length) return 'T';
    const ch = chars[0];
    return /[a-z]/.test(ch) ? ch.toUpperCase() : ch;
  }

  /** Display name for a Toy Hub identity (site user, or Bilibili-only user). */
  function displayNameOf(user) {
    if (!user) return '玩家';
    return user.nickname || user.display_name || user.uname || user.email || (user.mid ? `MID ${user.mid}` : '玩家');
  }

  function formatSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
  }

  function formatTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso || '—');
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function formatDate(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso || '—');
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  function formatCount(n) {
    return String(Number(n) || 0);
  }

  function formatPlays(n) {
    const num = Number(n) || 0;
    if (num >= 100000000) return (num / 100000000).toFixed(1).replace(/\.0$/, '') + ' 亿';
    if (num >= 10000) return (num / 10000).toFixed(1).replace(/\.0$/, '') + ' 万';
    return String(num);
  }

  function safeFilename(name) {
    const cleaned = String(name == null ? '' : name)
      .replace(/[\\/:*?"<>|\s]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 80);
    return cleaned || 'cloud-save';
  }

  // ------------------------------------------------------------- connection
  function setConn(status) {
    state.conn = status;
    const pill = $('#connStatus');
    const text = $('#connStatusText');
    if (pill) pill.dataset.state = status;
    if (text) text.textContent = status === 'online' ? '在线' : status === 'offline' ? '离线' : '连接中';
    const dot = $('#nodeStatusDot');
    if (dot) dot.dataset.state = status;
    const node = $('#nodeStatus');
    if (node) node.textContent = status === 'online' ? '在线' : status === 'offline' ? '离线' : '连接中';
  }

  function toast(message, type = 'info') {
    const el = $('#toast');
    const text = $('#toastText');
    const use = $('#toastIconUse');
    if (!el || !text) return;
    el.dataset.type = type;
    text.textContent = message;
    if (use) use.setAttribute('href', type === 'success' ? '#i-check' : type === 'error' ? '#i-alert' : '#i-info');
    el.hidden = false;
    el.style.animation = 'none';
    void el.offsetWidth; // restart the slide-in animation
    el.style.animation = '';
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => { el.hidden = true; }, 3400);
  }

  // -------------------------------------------------------------------- API
  class ApiError extends Error {
    constructor(message, status) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
    }
  }

  async function api(path, options = {}) {
    const opts = {
      method: options.method || 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    };
    if (options.body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(options.body);
    }
    if (state.ssoToken) {
      // After an in-page login the site token takes precedence; the skylin_sso
      // cookie remains a valid fallback after a page reload.
      opts.headers.Authorization = 'Bearer ' + state.ssoToken;
    }
    let res;
    try {
      res = await fetch(apiUrl(path), opts);
    } catch (err) {
      setConn('offline');
      throw new ApiError('无法连接服务，请确认服务已启动', 0);
    }
    setConn('online');
    let payload = null;
    let text = '';
    try {
      text = await res.text();
    } catch (err) {
      text = '';
    }
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch (err) {
        payload = null;
      }
    }
    if (!res.ok) {
      const message = payload && typeof payload.error === 'string' && payload.error
        ? payload.error
        : `请求失败（HTTP ${res.status}）`;
      throw new ApiError(message, res.status);
    }
    if (payload === null || typeof payload !== 'object') throw new ApiError('服务返回了无法解析的数据', 0);
    return payload;
  }

  /** Site-account endpoints live at the absolute site root (/api/auth/*), NOT
      under the Toy Hub prefix: Caddy routes them to chat-app, the identity
      authority. Keep these URLs absolute on purpose. */
  function siteAuthUrl(path) {
    return '/' + String(path).replace(/^\/+/, '');
  }

  async function siteAuth(path, method, body) {
    const opts = {
      method: method || 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    if (state.ssoToken) opts.headers.Authorization = 'Bearer ' + state.ssoToken;
    let res;
    try {
      res = await fetch(siteAuthUrl(path), opts);
    } catch (err) {
      setConn('offline');
      throw new ApiError('无法连接站点账户服务，请确认账户中心可访问', 0);
    }
    setConn('online');
    let payload = null;
    const text = await res.text().catch(() => '');
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch (err) {
        payload = null;
      }
    }
    if (!res.ok) {
      let message = '';
      if (payload && typeof payload === 'object') {
        message = payload.error || payload.message || '';
      }
      if (!message) {
        message = (res.status === 404 || res.status === 405) && path.indexOf('/api/auth/') === 0
          ? '站点账户接口不可用（/api/auth/* 未接入或账户中心未启动）'
          : `请求失败（HTTP ${res.status}）`;
      }
      throw new ApiError(message, res.status);
    }
    if (payload === null || typeof payload !== 'object') throw new ApiError('站点账户服务返回了无法解析的数据', 0);
    return payload;
  }

  // --------------------------------------------------------------- auth view
  function setAuthMode(mode) {
    state.authMode = mode === 'register' ? 'register' : 'login';
    const register = state.authMode === 'register';
    const loginTab = $('#loginTab');
    const registerTab = $('#registerTab');
    loginTab.classList.toggle('is-active', !register);
    registerTab.classList.toggle('is-active', register);
    loginTab.setAttribute('aria-selected', String(!register));
    registerTab.setAttribute('aria-selected', String(register));
    $('#nicknameField').hidden = !register;
    $('#authPassword').setAttribute('autocomplete', register ? 'new-password' : 'current-password');
    $('#authTitle').textContent = register ? '创建站点账户' : '登录 TOY // HUB';
    $('#authHint').textContent = register
      ? '在站点统一账户中心注册（邮箱 + 密码，至少 6 位），无需邮箱验证码；昵称留空时由邮箱前缀生成（最多 20 字符）。'
      : '使用站点统一账户（skylin.xin）的邮箱与密码登录；没有邮箱验证码这一步。';
    const submit = $('#authSubmit');
    submit.querySelector('span').textContent = register ? '注册并进入' : '登录';
    submit.querySelector('use').setAttribute('href', register ? '#i-check' : '#i-arrow-right');
    clearAuthError();
    if (!authBusy) submit.disabled = false;
  }

  function setAuthBusy(busy) {
    authBusy = busy;
    const submit = $('#authSubmit');
    submit.disabled = busy;
    submit.querySelector('span').textContent = busy
      ? '处理中…'
      : (state.authMode === 'register' ? '注册并进入' : '登录');
  }

  function showAuthError(message) {
    const el = $('#authError');
    if (!message) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.textContent = message;
    el.hidden = false;
  }

  function clearAuthError() {
    showAuthError('');
  }

  function showBoot() {
    $('#bootView').hidden = false;
    $('#authView').hidden = true;
    $('#appView').hidden = true;
  }

  function showAuth() {
    $('#bootView').hidden = true;
    $('#authView').hidden = false;
    $('#appView').hidden = true;
    const topbarUser = $('#topbarUser');
    topbarUser.hidden = true;
    topbarUser.textContent = '';
    topbarUser.removeAttribute('title');
    $('#topbarAuthBtn').textContent = '登录';
    setAuthMode(state.authMode);
  }

  function showApp() {
    $('#bootView').hidden = true;
    $('#authView').hidden = true;
    $('#appView').hidden = false;
    const user = state.user;
    const topbarUser = $('#topbarUser');
    if (user) {
      topbarUser.hidden = false;
      topbarUser.textContent = displayNameOf(user);
      topbarUser.title = user.email || user.mid || '';
    } else {
      topbarUser.hidden = true;
      topbarUser.textContent = '';
      topbarUser.removeAttribute('title');
    }
    $('#topbarAuthBtn').textContent = user ? '退出登录' : '登录';
    $$('.tabs__item').forEach((link) => {
      link.hidden = !user && link.hasAttribute('data-auth-required');
    });
  }

  function clearUserState() {
    state.ssoToken = null;
    state.user = null;
    state.authKind = null;
    state.biliLinks = [];
    state.favorites = [];
    state.cloud = [];
    state.favoritesCount = 0;
    state.cloudCount = 0;
    setTabCount('#tabCountFavorites', 0);
    setTabCount('#tabCountCloud', 0);
    setTabCount('#tabCountBili', 0);
  }

  function showGuestPlaza() {
    clearUserState();
    closeModal();
    showApp();
    applyTab('toys', { updateHash: true });
    refreshPublic();
  }

  function resetToLoggedOut() {
    clearUserState();
    closeModal();
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
    showAuth();
  }

  function handleAuthFailure(err) {
    if (!err || err.status !== 401) return false;
    resetToLoggedOut();
    toast('登录状态已失效，请重新登录', 'error');
    return true;
  }

  // ------------------------------------------------------------------- boot
  function applyMe(me) {
    state.user = me.user || null;
    state.authKind = me.auth_kind || null;
    state.biliLinks = Array.isArray(me.bili_links) ? me.bili_links : [];
    state.favoritesCount = Number(me.favorites_count) || 0;
    state.cloudCount = Number(me.cloud_count) || 0;
    if (state.user) {
      const topbarUser = $('#topbarUser');
      topbarUser.hidden = false;
      topbarUser.textContent = displayNameOf(state.user);
      topbarUser.title = state.user.email || state.user.mid || '';
      $('#topbarAuthBtn').textContent = '退出登录';
    }
    renderOverview();
    renderAccount();
  }

  async function refreshMe(options = {}) {
    try {
      const me = await api('/api/auth/me');
      applyMe(me);
      return true;
    } catch (err) {
      if (handleAuthFailure(err)) return false;
      if (!options.silent) toast(err.message, 'error');
      return false;
    }
  }

  async function refreshPublic() {
    const [health, stats, support] = await Promise.all([
      api('/api/health').catch(() => null),
      api('/api/stats').catch(() => null),
      api('/api/support').catch(() => null),
    ]);
    if (health && typeof health.version === 'string') {
      state.health = health;
      const version = `v${health.version}`;
      $('#nodeVersion').textContent = version;
      $('#footVersion').textContent = version;
    }
    if (stats) {
      state.stats = stats;
    }
    if (support) {
      state.support = {
        webpage: typeof support.webpage === 'string' ? support.webpage : SUPPORT_FALLBACK.webpage,
        project_url: typeof support.project_url === 'string' ? support.project_url : SUPPORT_FALLBACK.project_url,
        bilibili: typeof support.bilibili === 'string' ? support.bilibili : SUPPORT_FALLBACK.bilibili,
        message: typeof support.message === 'string' && support.message.trim()
          ? support.message
          : SUPPORT_FALLBACK.message,
      };
    }
    renderNodeStats();
    renderSupport();
  }

  async function pingHealth() {
    try {
      const res = await fetch(apiUrl('/api/health'), { cache: 'no-store', credentials: 'same-origin' });
      if (!res.ok) throw new Error('health check failed');
      const data = await res.json();
      state.health = data;
      setConn('online');
      const version = `v${data.version}`;
      $('#nodeVersion').textContent = version;
      $('#footVersion').textContent = version;
    } catch (err) {
      setConn('offline');
    }
  }

  // ----------------------------------------------------------------- tabs
  function tabFromHash() {
    const match = /^#\/([a-z]+)/.exec(window.location.hash || '');
    return match && TABS.includes(match[1]) ? match[1] : 'toys';
  }

  function setTabCount(selector, count) {
    const el = $(selector);
    if (!el) return;
    const n = Number(count) || 0;
    el.hidden = n <= 0;
    el.textContent = n > 0 ? String(n) : '';
  }

  function applyTab(tab, options = {}) {
    if (!TABS.includes(tab)) tab = 'toys';
    if (!state.user) {
      const item = $(`.tabs__item[data-tab="${tab}"]`);
      if (!item || item.hasAttribute('data-auth-required')) tab = 'toys';
    }
    state.tab = tab;
    $$('.view').forEach((view) => {
      view.hidden = view.dataset.view !== tab;
    });
    $$('.tabs__item').forEach((link) => {
      const active = link.dataset.tab === tab;
      link.classList.toggle('is-active', active);
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    if (options.updateHash && window.location.hash !== `#/${tab}`) {
      window.history.replaceState(null, '', `#/${tab}`);
    }
    refreshTab(tab);
  }

  function refreshTab(tab) {
    if (tab === 'toys') {
      loadToys({ reset: true });
      return;
    }
    if (tab === 'support') {
      refreshPublic();
      return;
    }
    if (!state.user) return;
    if (tab === 'overview') {
      refreshMe({ silent: true });
      loadFavorites({ silent: true });
      loadCloud({ silent: true });
      refreshPublic();
    } else if (tab === 'favorites') {
      loadFavorites();
    } else if (tab === 'cloud') {
      loadCloud();
    } else if (tab === 'account') {
      refreshMe();
    }
  }

  function onHashChange() {
    applyTab(tabFromHash(), { updateHash: true });
  }

  // -------------------------------------------------------------- favorites
  function favCardHtml(item) {
    const toyId = String(item.toy_id == null ? '' : item.toy_id);
    const title = item.title || toyId || '未命名玩具';
    const url = safeUrl(item.url);
    const play = favoritePlayHref(item.url, item.version, toyId);
    const poster = safeUrl(item.poster);
    const initial = esc(initialOf(title));
    const posterInner = `<span class="fav-card__initial" aria-hidden="true">${initial}</span>${
      poster
        ? `<img src="${esc(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-fallback="hide">`
        : ''
    }`;
    const posterBlock = play
      ? `<a class="fav-card__poster" href="${esc(play)}" aria-label="进入游戏 ${esc(title)}">${posterInner}</a>`
      : url
      ? `<a class="fav-card__poster" href="${esc(url)}" target="_blank" rel="noopener noreferrer" aria-label="打开 ${esc(title)}">${posterInner}</a>`
      : `<div class="fav-card__poster">${posterInner}</div>`;
    const openButton = play
      ? `<a class="btn btn--primary btn--sm" href="${esc(play)}">${icon('play')}<span>进入游戏</span></a>`
      : url
      ? `<a class="btn btn--primary btn--sm" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${icon('external')}<span>B 站打开</span></a>`
      : `<span class="btn btn--ghost btn--sm" aria-disabled="true">链接无效</span>`;
    return `<article class="fav-card panel">
      ${posterBlock}
      <div class="fav-card__body">
        <div class="fav-card__tags">
          ${item.category ? `<span class="tag">${esc(item.category)}</span>` : ''}
          ${item.author ? `<span class="fav-card__author">${esc(item.author)}</span>` : ''}
        </div>
        <h3 class="fav-card__title">${esc(title)}</h3>
        <p class="fav-card__id" title="${esc(toyId)}">${esc(toyId)}</p>
        <div class="fav-card__foot">
          ${openButton}
          <button type="button" class="icon-btn icon-btn--danger" data-action="delete-favorite" data-id="${esc(toyId)}" title="移除收藏" aria-label="移除收藏 ${esc(title)}">${icon('trash')}</button>
        </div>
      </div>
    </article>`;
  }

  function renderFavorites() {
    const items = state.favorites;
    $('#favCount').textContent = formatCount(items.length);
    const grid = $('#favGrid');
    const empty = $('#favEmpty');
    grid.hidden = items.length === 0;
    empty.hidden = items.length !== 0;
    grid.innerHTML = items.map(favCardHtml).join('');
  }

  async function loadFavorites(options = {}) {
    const seq = ++favoritesSeq;
    loadState.favorites = true;
    try {
      const data = await api('/api/favorites');
      if (seq !== favoritesSeq) return;
      state.favorites = Array.isArray(data.items) ? data.items : [];
      state.favoritesCount = state.favorites.length;
      renderFavorites();
      renderOverview();
    } catch (err) {
      if (seq !== favoritesSeq) return;
      if (handleAuthFailure(err)) return;
      if (!options.silent) toast(err.message, 'error');
    } finally {
      if (seq === favoritesSeq) loadState.favorites = false;
    }
  }

  async function deleteFavorite(toyId) {
    const item = state.favorites.find((f) => String(f.toy_id) === String(toyId));
    const label = item ? (item.title || item.toy_id) : toyId;
    if (!window.confirm(`确定移除收藏「${label}」？`)) return;
    try {
      await api(`/api/favorites/${encodeURIComponent(toyId)}`, { method: 'DELETE' });
      state.favorites = state.favorites.filter((f) => String(f.toy_id) !== String(toyId));
      state.favoritesCount = state.favorites.length;
      renderFavorites();
      renderOverview();
      toast('已移除收藏', 'success');
    } catch (err) {
      if (!handleAuthFailure(err)) toast(err.message, 'error');
    }
  }

  // ------------------------------------------------------------------- toys
  function toyCardHtml(toy) {
    const toyId = String(toy && toy.id != null ? toy.id : '');
    const title = toy && toy.title ? toy.title : (toyId || '未命名 Toy');
    const url = safeUrl(toy && toy.url);
    const play = toyPlayHref(toy);
    const poster = safeUrl((toy && (toy.poster_url || toy.poster)) || '');
    const category = toy && toy.category ? String(toy.category) : '';
    const categoryLabel = TOY_CATEGORY_LABELS[category] || category || 'Toy';
    const author = toy && toy.author ? String(toy.author) : '';
    const plays = Number(toy && toy.play_count) || 0;
    const initial = esc(initialOf(title));
    const posterInner = `<span class="fav-card__initial" aria-hidden="true">${initial}</span>${
      poster
        ? `<img src="${esc(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-fallback="hide">`
        : ''
    }`;
    const posterBlock = play
      ? `<a class="fav-card__poster" href="${esc(play)}" aria-label="进入游戏 ${esc(title)}" title="在网页启动器中进入游戏">${posterInner}</a>`
      : `<div class="fav-card__poster">${posterInner}</div>`;
    let actions = '';
    if (play) {
      actions += `<a class="btn btn--primary btn--sm" href="${esc(play)}" title="在网页启动器中进入游戏（支持判定改写生效）">${icon('play')}<span>进入游戏</span></a>`;
    }
    if (url) {
      actions += `<a class="btn btn--ghost btn--sm" href="${esc(url)}" target="_blank" rel="noopener noreferrer" title="在 B 站官方页面打开（不带网页启动器改写）">${icon('external')}<span>B 站打开</span></a>`;
    }
    if (!actions) {
      actions = `<span class="btn btn--ghost btn--sm" aria-disabled="true">链接无效</span>`;
    }
    return `<article class="fav-card panel">
      ${posterBlock}
      <div class="fav-card__body">
        <div class="fav-card__tags">
          <span class="tag">${esc(categoryLabel)}</span>
          ${author ? `<span class="fav-card__author">${esc(author)}</span>` : ''}
        </div>
        <h3 class="fav-card__title">${esc(title)}</h3>
        <p class="fav-card__id" title="${esc(toyId)}">${esc(toyId)}${plays ? ' · 游玩 ' + esc(formatPlays(plays)) : ''}</p>
        <div class="fav-card__foot">${actions}</div>
      </div>
    </article>`;
  }

  function renderToyFilters() {
    const toys = state.toys;
    $$('#toyFilters [data-toy-mode]').forEach((button) => {
      const mode = button.dataset.toyMode;
      let active = false;
      if (mode === 'category') active = toys.mode === 'category' && button.dataset.category === toys.category;
      else active = toys.mode === mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    const clear = $('#toysClear');
    const input = $('#toysKeyword');
    if (clear && input) clear.hidden = !input.value;
  }

  function renderToys() {
    const toys = state.toys;
    const grid = $('#toysGrid');
    const empty = $('#toysEmpty');
    const total = $('#toyTotal');
    if (grid) grid.innerHTML = toys.items.map(toyCardHtml).join('');
    if (total) {
      if (toys.mode === 'recommend') {
        total.textContent = '';
        total.hidden = true;
      } else {
        total.hidden = false;
        total.textContent = formatCount(toys.total);
      }
    }
    const showEmpty = toys.items.length === 0 && !toys.loading;
    if (empty) empty.hidden = !showEmpty;
    if (showEmpty) {
      const title = $('#toysEmptyTitle');
      const text = $('#toysEmptyText');
      if (toys.error) {
        title.textContent = '加载失败';
        text.textContent = toys.error;
      } else if (toys.mode === 'search') {
        title.textContent = '没有找到匹配的 Toy';
        text.textContent = '换个关键词，或点「全部」看看全部 Toy。';
      } else {
        title.textContent = '暂时没有可显示的 Toy';
        text.textContent = '刷新一下，或换个分类再试。';
      }
    }
    const info = $('#toysInfo');
    if (info) {
      if (toys.loading) info.textContent = '正在加载 Toy 广场…';
      else if (toys.error) info.textContent = '加载失败：' + toys.error;
      else if (toys.mode === 'category') info.textContent = (TOY_CATEGORY_LABELS[toys.category] || '全部') + ' · 共 ' + toys.total + ' 个';
      else if (toys.mode === 'search') info.textContent = '搜索 “' + toys.keyword + '” · 共 ' + toys.total + ' 个';
      else if (toys.mode === 'recommend') info.textContent = '每日推荐 · 第 ' + toys.page + ' 页';
      else info.textContent = '每周精选' + (toys.editionNo ? ' · 第 ' + toys.editionNo + ' 期' : '') + ' · 共 ' + toys.total + ' 个';
    }
    const more = $('#toysMore');
    if (more) {
      more.hidden = !toys.hasMore;
      more.disabled = toys.loading;
      more.textContent = toys.loading ? '加载中…' : '加载更多';
    }
    renderToyFilters();
  }

  function toyQuery(page) {
    const params = new URLSearchParams();
    const mode = state.toys.mode;
    params.set('mode', mode);
    if (mode === 'category') {
      params.set('category', state.toys.category);
      params.set('page', String(page));
      params.set('page_size', String(TOY_PAGE_SIZE));
    } else if (mode === 'search') {
      params.set('keyword', state.toys.keyword);
      params.set('page', String(page));
      params.set('page_size', String(TOY_PAGE_SIZE));
    } else if (mode === 'recommend') {
      params.set('page', String(page));
    }
    return '/api/toys?' + params.toString();
  }

  async function loadToys(options = {}) {
    const reset = options.reset === true;
    const requestedPage = reset ? 1 : (Number(options.page) || state.toys.page + 1);
    const seq = ++toysSeq;
    if (reset) {
      state.toys.page = 1;
      state.toys.items = [];
      state.toys.total = 0;
      state.toys.hasMore = false;
      state.toys.editionNo = null;
      state.toys.error = '';
    }
    state.toys.loading = true;
    renderToys();
    try {
      const data = await api(toyQuery(requestedPage));
      if (seq !== toysSeq) return;
      const items = Array.isArray(data.items) ? data.items : [];
      if (reset) state.toys.items = [];
      const seen = new Set(state.toys.items.map((toy) => String(toy.id)));
      items.forEach((toy) => {
        if (!toy || toy.id === undefined || toy.id === null) return;
        const id = String(toy.id);
        if (seen.has(id)) return;
        seen.add(id);
        state.toys.items.push(toy);
      });
      state.toys.page = Number(data.page) || requestedPage;
      state.toys.total = Number(data.total) || 0;
      state.toys.hasMore = data.has_more === true;
      state.toys.editionNo = data.edition_no != null ? data.edition_no : null;
      state.toys.loaded = true;
      state.toys.error = '';
    } catch (err) {
      if (seq !== toysSeq) return;
      state.toys.error = err.message || '加载失败';
      if (reset) state.toys.items = [];
      toast(state.toys.error, 'error');
    } finally {
      if (seq === toysSeq) {
        state.toys.loading = false;
        renderToys();
      }
    }
  }

  function setToyFilter(mode, category) {
    state.toys.mode = mode;
    state.toys.category = category || 'ALL';
    state.toys.keyword = '';
    const input = $('#toysKeyword');
    if (input) input.value = '';
    loadToys({ reset: true });
  }

  function handleToysSearch(event) {
    event.preventDefault();
    const input = $('#toysKeyword');
    const keyword = input ? input.value.trim() : '';
    if (!keyword) {
      setToyFilter('category', 'ALL');
      return;
    }
    state.toys.mode = 'search';
    state.toys.category = 'ALL';
    state.toys.keyword = keyword;
    loadToys({ reset: true });
  }

  function clearToysSearch() {
    const input = $('#toysKeyword');
    if (input) input.value = '';
    setToyFilter('category', 'ALL');
  }

  // ----------------------------------------------------------------- cloud
  function cloudRowHtml(item) {
    const toyId = String(item.toy_id == null ? '' : item.toy_id);
    const title = item.title || toyId;
    return `<article class="cloud-row panel">
      <span class="cloud-row__icon">${icon('cloud')}</span>
      <div class="cloud-row__main">
        <h3 class="cloud-row__title" title="${esc(title)}">${esc(title)}</h3>
        <p class="cloud-row__meta">
          <span class="mono">${esc(toyId)}</span>
          <span>${esc(formatSize(item.size))}</span>
          <span>${esc(formatTime(item.updated_at))}</span>
        </p>
      </div>
      <div class="cloud-row__actions">
        <button type="button" class="btn btn--ghost btn--sm" data-action="view-cloud" data-id="${esc(toyId)}">${icon('eye')}<span>查看</span></button>
        <button type="button" class="btn btn--ghost btn--sm" data-action="download-cloud" data-id="${esc(toyId)}">${icon('download')}<span>下载 JSON</span></button>
        <button type="button" class="icon-btn icon-btn--danger" data-action="delete-cloud" data-id="${esc(toyId)}" title="删除云存档" aria-label="删除云存档 ${esc(title)}">${icon('trash')}</button>
      </div>
    </article>`;
  }

  function renderCloud() {
    const items = state.cloud;
    $('#cloudCount').textContent = formatCount(items.length);
    const list = $('#cloudList');
    const empty = $('#cloudEmpty');
    list.hidden = items.length === 0;
    empty.hidden = items.length !== 0;
    list.innerHTML = items.map(cloudRowHtml).join('');
  }

  async function loadCloud(options = {}) {
    const seq = ++cloudSeq;
    loadState.cloud = true;
    try {
      const data = await api('/api/cloud');
      if (seq !== cloudSeq) return;
      state.cloud = Array.isArray(data.items) ? data.items : [];
      state.cloudCount = state.cloud.length;
      renderCloud();
      renderOverview();
    } catch (err) {
      if (seq !== cloudSeq) return;
      if (handleAuthFailure(err)) return;
      if (!options.silent) toast(err.message, 'error');
    } finally {
      if (seq === cloudSeq) loadState.cloud = false;
    }
  }

  async function fetchCloudDetail(toyId) {
    const data = await api(`/api/cloud/${encodeURIComponent(toyId)}`);
    if (!data.item) throw new ApiError('云存档数据缺失', 0);
    return data.item;
  }

  async function openCloudModal(toyId) {
    try {
      const item = await fetchCloudDetail(toyId);
      const text = JSON.stringify(item.data, null, 2);
      state.modal = { toyId: String(item.toy_id), title: item.title || item.toy_id, text };
      $('#modalTitle').textContent = state.modal.title;
      const size = new Blob([text]).size;
      $('#modalMeta').textContent = `${state.modal.toyId} · ${formatSize(size)} · 更新于 ${formatTime(item.updated_at)}`;
      $('#modalCode').textContent = text;
      $('#modal').hidden = false;
      document.body.classList.add('modal-open');
      $('#modalCloseBtn').focus();
    } catch (err) {
      if (!handleAuthFailure(err)) toast(err.message, 'error');
    }
  }

  function closeModal() {
    const modal = $('#modal');
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    document.body.classList.remove('modal-open');
    state.modal = null;
  }

  function downloadJson(filename, text) {
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function downloadCloud(toyId) {
    try {
      const item = await fetchCloudDetail(toyId);
      const text = JSON.stringify(item.data, null, 2);
      downloadJson(`${safeFilename(item.title || toyId)}.json`, text);
      toast('已开始下载 JSON', 'success');
    } catch (err) {
      if (!handleAuthFailure(err)) toast(err.message, 'error');
    }
  }

  async function deleteCloud(toyId) {
    const item = state.cloud.find((c) => String(c.toy_id) === String(toyId));
    const label = item ? (item.title || item.toy_id) : toyId;
    if (!window.confirm(`确定删除云存档「${label}」？此操作无法撤销。`)) return;
    try {
      await api(`/api/cloud/${encodeURIComponent(toyId)}`, { method: 'DELETE' });
      state.cloud = state.cloud.filter((c) => String(c.toy_id) !== String(toyId));
      state.cloudCount = state.cloud.length;
      if (state.modal && String(state.modal.toyId) === String(toyId)) closeModal();
      renderCloud();
      renderOverview();
      toast('已删除云存档', 'success');
    } catch (err) {
      if (!handleAuthFailure(err)) toast(err.message, 'error');
    }
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (err) { /* use the fallback below */ }
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (err) {
      ok = false;
    }
    area.remove();
    return ok;
  }

  async function handleCopyModal() {
    if (!state.modal) return;
    const ok = await copyText(state.modal.text);
    toast(ok ? '已复制 JSON 到剪贴板' : '复制失败，请手动选择文本复制', ok ? 'success' : 'error');
  }

  function handleDownloadModal() {
    if (!state.modal) return;
    downloadJson(`${safeFilename(state.modal.title)}.json`, state.modal.text);
    toast('已开始下载 JSON', 'success');
  }

  // --------------------------------------------------------------- account
  function biliItemHtml(link) {
    const face = safeUrl(link.face);
    const uname = link.uname || 'B 站用户';
    const mid = String(link.mid == null ? '' : link.mid);
    const canUnlink = state.authKind !== 'bili';
    return `<li class="bili-item">
      <span class="bili-item__avatar" aria-hidden="true"><span>${esc(initialOf(uname))}</span>${
        face
          ? `<img src="${esc(face)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-fallback="hide">`
          : ''
      }</span>
      <div class="bili-item__main">
        <p class="bili-item__name">${esc(uname)}<span class="lvl">LV${esc(link.level == null ? 0 : link.level)}</span></p>
        <p class="bili-item__meta">MID ${esc(mid)} · 绑定于 ${esc(formatDate(link.created_at))}</p>
      </div>
      ${canUnlink
        ? `<button type="button" class="btn btn--ghost btn--sm" data-action="unlink-bili" data-id="${esc(mid)}">${icon('link')}<span>解除绑定</span></button>`
        : '<span class="hint">当前为 B 站独立登录</span>'}
    </li>`;
  }

  function renderAccount() {
    const user = state.user;
    if (!user) return;
    const name = displayNameOf(user);
    const biliOnly = state.authKind === 'bili';
    $('#profileTitle').textContent = biliOnly ? 'BILIBILI ACCOUNT' : 'SITE ACCOUNT';
    $('#accountName').textContent = name;
    $('#accountEmail').textContent = user.email || (user.mid ? `B 站账号 · MID ${user.mid}` : '未绑定邮箱');
    $('#accountId').textContent = user.id != null ? `#${user.id}` : (user.mid ? `MID ${user.mid}` : '—');
    $('#accountUsername').textContent = biliOnly ? (user.uname || '—') : (user.username || '—');
    $('#accountAvatar').textContent = initialOf(name);
    const bindWrap = $('#accountBindSiteWrap');
    if (bindWrap) bindWrap.hidden = !(biliOnly && state.biliLinks.length);

    $('#biliCount').textContent = formatCount(state.biliLinks.length);
    const list = $('#biliList');
    const empty = $('#biliEmpty');
    if (state.biliLinks.length === 0) {
      list.hidden = true;
      list.innerHTML = '';
      empty.hidden = false;
    } else {
      empty.hidden = true;
      list.hidden = false;
      list.innerHTML = state.biliLinks.map(biliItemHtml).join('');
    }
    setTabCount('#tabCountBili', state.biliLinks.length);
  }

  async function unlinkBili(mid) {
    const link = state.biliLinks.find((b) => String(b.mid) === String(mid));
    const label = link ? (link.uname || link.mid) : mid;
    if (!window.confirm(`确定解除与 B 站账号「${label}」的绑定？该账号的 B 站令牌会立即失效。`)) return;
    try {
      await api(`/api/bili/link/${encodeURIComponent(mid)}`, { method: 'DELETE' });
      state.biliLinks = state.biliLinks.filter((b) => String(b.mid) !== String(mid));
      renderAccount();
      renderOverview();
      toast('已解除绑定', 'success');
    } catch (err) {
      if (!handleAuthFailure(err)) toast(err.message, 'error');
    }
  }

  // --------------------------------------------------------------- overview
  function renderNodeStats() {
    const stats = state.stats;
    if (stats) {
      $('#nodeUsers').textContent = formatCount(stats.users);
      $('#nodeFavorites').textContent = formatCount(stats.favorites);
      $('#nodeCloud').textContent = formatCount(stats.cloud_saves);
      $('#nodeBili').textContent = formatCount(stats.bili_links);
    }
    if (state.health && typeof state.health.version === 'string') {
      const version = `v${state.health.version}`;
      $('#nodeVersion').textContent = version;
      $('#footVersion').textContent = version;
    }
  }

  function setSupportLink(el, url) {
    const safe = safeUrl(url);
    if (safe) {
      el.href = safe;
      el.hidden = false;
    } else {
      el.removeAttribute('href');
      el.hidden = true;
    }
  }

  function renderSupport() {
    const support = state.support;
    $('#overviewSupportMsg').textContent = support.message;
    $('#supportMessage').textContent = support.message;
    setSupportLink($('#supportWebLink'), nonSelfUrl(support.webpage) || SUPPORT_FALLBACK.webpage);
    setSupportLink($('#supportBiliLink'), support.bilibili);
    setSupportLink($('#overviewWebLink'), nonSelfUrl(support.webpage) || SUPPORT_FALLBACK.webpage);
    setSupportLink($('#overviewProjectLink'), support.project_url);
    setSupportLink($('#overviewBiliLink'), support.bilibili);
    setSupportLink($('#supportProjectLink'), support.project_url);
  }

  function renderOverview() {
    const user = state.user;
    if (!user) return;
    $('#overviewName').textContent = displayNameOf(user);
    $('#statFavorites').textContent = formatCount(state.favoritesCount);
    $('#statCloud').textContent = formatCount(state.cloudCount);
    $('#statBili').textContent = formatCount(state.biliLinks.length);
    setTabCount('#tabCountFavorites', state.favoritesCount);
    setTabCount('#tabCountCloud', state.cloudCount);
    setTabCount('#tabCountBili', state.biliLinks.length);
    renderNodeStats();
    renderSupport();
  }

  async function refreshOverview() {
    const button = $('#overviewRefresh');
    button.disabled = true;
    try {
      await Promise.allSettled([
        refreshMe({ silent: true }),
        loadFavorites({ silent: true }),
        loadCloud({ silent: true }),
        refreshPublic(),
      ]);
      if (state.conn === 'online') toast('概览已刷新', 'success');
      else toast('无法连接服务，请确认服务已启动', 'error');
    } finally {
      button.disabled = false;
    }
  }

  // ----------------------------------------------------------------- events
  async function handleAuthSubmit(event) {
    event.preventDefault();
    if (authBusy) return;
    const mode = state.authMode;
    const email = $('#authEmail').value.trim();
    const password = $('#authPassword').value;
    const nicknameInput = $('#authNickname').value.trim();
    if (!email) {
      showAuthError('请输入邮箱');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      showAuthError('邮箱格式看起来不正确');
      return;
    }
    if (password.length < 6) {
      showAuthError('密码至少需要 6 位');
      return;
    }
    const pendingBind = state.authKind === 'bili' && state.biliLinks.length
      ? { ...state.biliLinks[0] }
      : null;
    clearAuthError();
    setAuthBusy(true);
    try {
      const body = { email, password };
      if (mode === 'register') {
        // Site account centre expects {email, nickname, password}.  An empty
        // nickname is derived from the email local part (max 20 characters).
        const localPart = email.split('@')[0].slice(0, 20) || 'player';
        body.nickname = (nicknameInput || localPart).slice(0, 20);
      }
      // Site-root auth (chat-app), intentionally absolute instead of prefixed.
      const site = mode === 'register'
        ? await siteAuth('/api/auth/register', 'POST', body)
        : await siteAuth('/api/auth/login', 'POST', body);
      state.ssoToken = typeof site.token === 'string' && site.token ? site.token : null;
      if (pendingBind) {
        try {
          await api('/api/bili/link', {
            method: 'POST',
            body: {
              mid: String(pendingBind.mid),
              uname: pendingBind.uname || 'B 站用户',
              face: pendingBind.face || '',
              level: Number(pendingBind.level) || 0,
            },
          });
        } catch (err) {
          if (err.status === 409) {
            // Do not leave a Bilibili cookie that belongs to a different site
            // account; keep the just-authenticated site session instead.
            try {
              await api('/api/bili/web/logout', { method: 'POST' });
            } catch (ignored) {
              /* the site login still succeeded */
            }
            toast('站点账号已登录，但该 B 站账号已绑定其他站点账号，未合并', 'error');
          } else {
            toast('站点账号已登录，但 B 站账号合并失败：' + err.message, 'error');
          }
        }
      }
      let me;
      try {
        me = await api('/api/auth/me');
      } catch (err) {
        if (err.status === 401 && state.ssoToken) {
          // Token was not accepted by Toy Hub; retry once via the skylin_sso cookie.
          state.ssoToken = null;
          me = await api('/api/auth/me');
        } else {
          throw err;
        }
      }
      applyMe(me);
      $('#authForm').reset();
      showApp();
      applyTab('toys', { updateHash: true });
      toast(mode === 'register' ? '注册成功，已自动登录' : '登录成功', 'success');
    } catch (err) {
      showAuthError(err.message);
    } finally {
      setAuthBusy(false);
    }
  }

  async function doLogout() {
    let failed = false;
    try {
      // Site-root logout (chat-app) clears the shared skylin_sso cookie.
      await siteAuth('/api/auth/logout', 'POST');
    } catch (err) {
      if (err.status !== 401) {
        failed = true;
      }
    }
    try {
      await api('/api/bili/web/logout', { method: 'POST' });
    } catch (err) {
      failed = true;
    }
    if (failed) {
      toast('部分登录态未能清除，请刷新页面后再试', 'error');
    }
    resetToLoggedOut();
    toast('已退出登录', 'success');
  }

  async function handleActionClick(event) {
    if (!(event.target instanceof Element)) return;
    const trigger = event.target.closest('[data-action]');
    if (!trigger) return;
    const action = trigger.dataset.action;
    const id = trigger.dataset.id || '';
    if (action === 'delete-favorite') {
      event.preventDefault();
      deleteFavorite(id);
    } else if (action === 'view-cloud') {
      event.preventDefault();
      openCloudModal(id);
    } else if (action === 'download-cloud') {
      event.preventDefault();
      downloadCloud(id);
    } else if (action === 'delete-cloud') {
      event.preventDefault();
      deleteCloud(id);
    } else if (action === 'unlink-bili') {
      event.preventDefault();
      unlinkBili(id);
    } else if (action === 'refresh-favorites') {
      event.preventDefault();
      loadFavorites();
    } else if (action === 'refresh-cloud') {
      event.preventDefault();
      loadCloud();
    }
  }

  function handleImageError(event) {
    const target = event.target;
    if (target instanceof HTMLImageElement && target.dataset.fallback === 'hide') {
      target.hidden = true;
    }
  }

  function bindEvents() {
    $('#loginTab').addEventListener('click', () => setAuthMode('login'));
    $('#registerTab').addEventListener('click', () => setAuthMode('register'));
    $('#authForm').addEventListener('submit', handleAuthSubmit);
    $('#authForm').addEventListener('input', () => {
      if (!$('#authError').hidden) clearAuthError();
    });
    $('#topbarAuthBtn').addEventListener('click', () => {
      if (state.user) {
        doLogout();
        return;
      }
      if ($('#appView').hidden === false) {
        showAuth();
        return;
      }
      const email = $('#authEmail');
      if (email) {
        email.focus();
        email.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    });
    $('#guestPlazaBtn').addEventListener('click', showGuestPlaza);
    $('#accountLogoutBtn').addEventListener('click', doLogout);
    const accountSiteLoginBtn = $('#accountSiteLoginBtn');
    if (accountSiteLoginBtn) {
      accountSiteLoginBtn.addEventListener('click', () => {
        setAuthMode('login');
        showAuth();
      });
    }
    $('#overviewRefresh').addEventListener('click', refreshOverview);
    $('#favRefresh').addEventListener('click', () => loadFavorites());
    $('#cloudRefresh').addEventListener('click', () => loadCloud());
    $('#toysRefresh').addEventListener('click', () => loadToys({ reset: true }));
    $('#toysRetry').addEventListener('click', () => loadToys({ reset: true }));
    $('#toysMore').addEventListener('click', () => {
      if (state.toys.loading || !state.toys.hasMore) return;
      loadToys({ page: state.toys.page + 1 });
    });
    $('#toysSearchForm').addEventListener('submit', handleToysSearch);
    $('#toysKeyword').addEventListener('input', () => {
      const clear = $('#toysClear');
      if (clear) clear.hidden = !$('#toysKeyword').value;
    });
    $('#toysClear').addEventListener('click', clearToysSearch);
    $('#toyFilters').addEventListener('click', (event) => {
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest('[data-toy-mode]');
      if (!button) return;
      const mode = button.dataset.toyMode;
      if (mode === 'category') setToyFilter('category', button.dataset.category || 'ALL');
      else setToyFilter(mode, 'ALL');
    });
    $('#modalCloseBtn').addEventListener('click', closeModal);
    $('#modalBackdrop').addEventListener('click', closeModal);
    $('#modalCopyBtn').addEventListener('click', handleCopyModal);
    $('#modalDownloadBtn').addEventListener('click', handleDownloadModal);
    window.addEventListener('hashchange', onHashChange);
    document.addEventListener('click', handleActionClick);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeModal();
    });
    document.addEventListener('error', handleImageError, true);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) pingHealth();
    });
    window.setInterval(pingHealth, 45000);
  }

  async function boot() {
    bindEvents();
    setAuthMode('login');
    try {
      const me = await api('/api/auth/me');
      applyMe(me);
      showApp();
      applyTab(tabFromHash(), { updateHash: true });
      refreshPublic();
    } catch (err) {
      if (err.status !== 401) toast(err.message, 'error');
      showGuestPlaza();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
