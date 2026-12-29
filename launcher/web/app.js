(function () {
  'use strict';

  var bridge = window.chrome && window.chrome.webview ? window.chrome.webview : null;
  var $ = function (id) { return document.getElementById(id); };
  var HUB_PROMPT_KEY = 'btl.hubPrompt.v1';
  var RECENT_KEY = 'btl.recent.v1';
  var FAVORITES_KEY = 'btl.favorites.v2';
  var MAX_RECENT = 12;
  var PAGE_SIZE = 24;
  var FIRST_RUN_KEY = 'btl.firstRunAck.v1';
  // supportInfo.project_url from Toy Hub can override this.
  var PROJECT_URL = 'https://github.com/cbxwsll/bili-toy-hub';
  var AUTHOR_HOME = 'https://skylin.xin/';

  var TABS = [
    { key: 'recommend', label: '推荐', mode: 'recommend', category: 'ALL' },
    { key: 'weekly', label: '每周精选', mode: 'weekly', category: 'ALL' },
    { key: 'favorites', label: '我的收藏', mode: 'favorites', category: 'ALL' },
    { key: 'cloud', label: '云存档', mode: 'cloud', category: 'ALL' },
    { key: 'category:ALL', label: '全部', mode: 'category', category: 'ALL' },
    { key: 'category:GAME', label: '游戏', mode: 'category', category: 'GAME' },
    { key: 'category:INTERACTIVE_PLAY', label: '互动玩法', mode: 'category', category: 'INTERACTIVE_PLAY' },
    { key: 'category:TOOL', label: '工具', mode: 'category', category: 'TOOL' },
    { key: 'category:TEST', label: '测试', mode: 'category', category: 'TEST' },
    { key: 'category:GUIDE', label: '攻略', mode: 'category', category: 'GUIDE' },
    { key: 'category:COLLECTION', label: '合集', mode: 'category', category: 'COLLECTION' },
    { key: 'category:OTHER', label: '其他', mode: 'category', category: 'OTHER' }
  ];

  var CATEGORY_LABELS = {
    ALL: '全部',
    GAME: '游戏',
    INTERACTIVE_PLAY: '互动玩法',
    TOOL: '工具',
    TEST: '测试',
    GUIDE: '攻略',
    COLLECTION: '合集',
    OTHER: '其他'
  };

  var state = {
    mode: 'recommend',
    category: 'ALL',
    keyword: '',
    page: 1,
    items: [],
    ids: new Set(),
    loading: false,
    requestSeq: 0,
    hasMore: false,
    activeKey: 'recommend',
    baseMode: 'recommend',
    baseCategory: 'ALL',
    baseKey: 'recommend'
  };

  var pendingApi = new Map();
  var pendingHub = new Map();
  var apiSeq = 0;
  var hubSeq = 0;
  var account = null;
  var hub = {
    reachable: false,
    loggedIn: false,
    authKind: 'none',
    baseUrl: 'http://127.0.0.1:8788',
    email: '',
    displayName: '',
    biliLinks: [],
    warning: null,
    biliMid: 0
  };
  var hubLoaded = false;
  var hubTab = 'login';
  var hubBindMode = false;
  var supportInfo = { webpage: '', bilibili: '', message: '', project_url: '' };
  var supportPromptChecked = false;
  var firstRunAcknowledged = false;
  var favorites = [];
  var favoriteIds = new Set();
  var favoritesSynced = false;
  var cloudItems = [];
  var cloudSeq = 0;
  var toastTimer = null;
  var cloudDeleteTimers = new Map();

  function send(message) {
    if (!bridge) {
      return;
    }
    try {
      bridge.postMessage(message);
    } catch (error) {
      showToast('启动器通信失败：' + error.message);
    }
  }

  function requestApi(action, params) {
    return new Promise(function (resolve, reject) {
      if (!bridge) {
        reject(new Error('请通过 BiliToy Launcher 启动器打开'));
        return;
      }

      var id = 'api-' + (++apiSeq);
      var timer = setTimeout(function () {
        if (pendingApi.has(id)) {
          pendingApi.delete(id);
          reject(new Error('请求超时'));
        }
      }, 30000);

      pendingApi.set(id, {
        resolve: function (value) {
          clearTimeout(timer);
          resolve(value);
        },
        reject: function (error) {
          clearTimeout(timer);
          reject(error);
        }
      });

      send({ type: 'api', id: id, action: action, params: params || {} });
    });
  }

  function requestHub(action, params) {
    return new Promise(function (resolve, reject) {
      if (!bridge) {
        reject(new Error('请通过 BiliToy Launcher 启动器打开'));
        return;
      }

      var id = 'hub-' + (++hubSeq);
      var timer = setTimeout(function () {
        if (pendingHub.has(id)) {
          pendingHub.delete(id);
          reject(new Error('Toy Hub 请求超时'));
        }
      }, 30000);

      pendingHub.set(id, {
        resolve: function (value) {
          clearTimeout(timer);
          resolve(value);
        },
        reject: function (error) {
          clearTimeout(timer);
          reject(error);
        }
      });

      send({ type: 'hub', id: id, action: action, params: params || {} });
    });
  }

  function showToast(message) {
    var toast = $('toast');
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toast.hidden = true;
    }, 3600);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (character) {
      return {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      }[character];
    });
  }

  function safeHttpUrl(value) {
    try {
      var url = new URL(value, location.href);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        return url.href;
      }
    } catch (error) {
      /* ignore */
    }
    return '';
  }

  function openExternalUrl(value) {
    var url = safeHttpUrl(value);
    if (!url) {
      showToast('链接无效');
      return;
    }
    send({ type: 'openExternal', url: url });
  }

  function formatCount(value) {
    var count = Number(value) || 0;
    if (count >= 100000000) {
      return (count / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
    }
    if (count >= 10000) {
      return (count / 10000).toFixed(1).replace(/\.0$/, '') + '万';
    }
    return String(count);
  }

  function formatBytes(value) {
    var size = Number(value) || 0;
    if (size >= 1024 * 1024) {
      return (size / 1024 / 1024).toFixed(1) + ' MB';
    }
    if (size >= 1024) {
      return (size / 1024).toFixed(1) + ' KB';
    }
    return size + ' B';
  }

  function formatTime(value) {
    if (value == null || value === '') {
      return '';
    }
    var date;
    if (typeof value === 'number') {
      date = new Date(value < 100000000000 ? value * 1000 : value);
    } else {
      date = new Date(value);
    }
    if (isNaN(date.getTime())) {
      return String(value);
    }
    return date.toLocaleString('zh-CN', {
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  }

  function toyIdOf(toy) {
    if (!toy) {
      return '';
    }
    return String(toy.toy_id != null ? toy.toy_id : (toy.id != null ? toy.id : (toy.url || '')));
  }

  function setAvatarElement(element, imageUrl, fallback) {
    element.innerHTML = '';
    var url = safeHttpUrl(imageUrl || '');
    if (!url) {
      element.textContent = fallback || '?';
      return;
    }
    var image = document.createElement('img');
    image.src = url;
    image.alt = '';
    image.referrerPolicy = 'no-referrer';
    image.addEventListener('error', function () {
      element.textContent = fallback || '?';
    });
    element.appendChild(image);
  }

  /* ------------------------------------------------------------------ */
  /* Bilibili account                                                   */
  /* ------------------------------------------------------------------ */

  function updateBiliAccount(value) {
    account = value && typeof value === 'object' ? value : null;
    var avatar = $('biliAvatar');
    var name = $('biliName');
    var chip = $('biliChip');

    if (account && account.isLogin) {
      setAvatarElement(avatar, account.face, (account.uname || 'B').slice(0, 1));
      name.textContent = account.uname || 'B站用户';
      chip.title = 'B 站账号：' + name.textContent;
    } else {
      avatar.textContent = '?';
      name.textContent = '未登录 B 站';
      chip.title = '点击登录 B 站账号';
    }

    if (!$('hubModal').hidden) {
      var reRender = hub.loggedIn || hubTab === 'bili';
      if (reRender) {
        renderHubPanel();
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* favorites                                                          */
  /* ------------------------------------------------------------------ */

  function readFavorites() {
    try {
      var raw = localStorage.getItem(FAVORITES_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed.filter(function (toy) {
        return toy && typeof toy.url === 'string' && toy.url;
      }).map(function (toy) {
        toy.toy_id = toyIdOf(toy);
        return toy;
      });
    } catch (error) {
      return [];
    }
  }

  function refreshFavoriteSet() {
    favoriteIds = new Set(favorites.map(function (toy) {
      return toyIdOf(toy);
    }));
  }

  function loadFavoritesFromStorage() {
    favorites = readFavorites();
    refreshFavoriteSet();
  }

  function saveFavorites() {
    refreshFavoriteSet();
    try {
      localStorage.setItem(FAVORITES_KEY, JSON.stringify(favorites));
    } catch (error) {
      /* ignore */
    }
  }

  function normalizeServerFavorite(item) {
    return {
      id: item.toy_id,
      toy_id: item.toy_id,
      title: item.title || '未命名 Toy',
      url: item.url || '',
      poster_url: item.poster || '',
      category: item.category || '',
      play_count: 0,
      user_info: { name: item.author || '', face: '' }
    };
  }

  function setFavoriteButton(button, on) {
    button.classList.toggle('on', on);
    button.textContent = on ? '★' : '☆';
    button.title = on ? '取消收藏' : '收藏';
  }

  function toggleFavorite(toy, button) {
    if (!toy || !toy.url) {
      return;
    }

    var id = toyIdOf(toy);
    var existingIndex = -1;
    for (var i = 0; i < favorites.length; i++) {
      if (toyIdOf(favorites[i]) === id) {
        existingIndex = i;
        break;
      }
    }

    var adding = existingIndex < 0;
    if (adding) {
      var copy = Object.assign({}, toy, { toy_id: id });
      favorites.unshift(copy);
    } else {
      favorites.splice(existingIndex, 1);
    }
    saveFavorites();

    if (button) {
      setFavoriteButton(button, adding);
    }

    if (hub.loggedIn) {
      requestHub('favorite', {
        toyId: id,
        toy: toy,
        favorite: adding
      }).catch(function (error) {
        showToast('收藏同步失败：' + error.message);
      });
    }

    showToast(adding ? '已收藏' : '已取消收藏');

    if (state.mode === 'favorites') {
      renderFavorites();
    }
  }

  function syncFavorites() {
    if (!hub.loggedIn) {
      return Promise.resolve();
    }

    return requestHub('favorites', {}).then(function (result) {
      var items = Array.isArray(result.items) ? result.items : [];
      var byUrl = new Map();
      favorites.forEach(function (toy) {
        byUrl.set(toy.url, toy);
      });

      var serverUrls = new Set();
      items.forEach(function (item) {
        if (!item || !item.url) {
          return;
        }
        serverUrls.add(item.url);
        if (!byUrl.has(item.url)) {
          var normalized = normalizeServerFavorite(item);
          favorites.push(normalized);
          byUrl.set(item.url, normalized);
        }
      });

      var localOnly = favorites.filter(function (toy) {
        return !serverUrls.has(toy.url);
      });
      saveFavorites();

      localOnly.forEach(function (toy) {
        requestHub('favorite', {
          toyId: toyIdOf(toy),
          toy: toy,
          favorite: true
        }).catch(function () {
          /* keep local copy */
        });
      });

      if (state.mode === 'favorites') {
        renderFavorites();
      }
    }).catch(function (error) {
      favoritesSynced = false;
      showToast('读取云端收藏失败：' + error.message);
    });
  }

  function createFavoriteButton(toy) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'fav-btn';
    setFavoriteButton(button, favoriteIds.has(toyIdOf(toy)));
    button.addEventListener('click', function (event) {
      event.stopPropagation();
      toggleFavorite(toy, button);
    });
    return button;
  }

  /* ------------------------------------------------------------------ */
  /* recent                                                             */
  /* ------------------------------------------------------------------ */

  function readRecent() {
    try {
      var raw = localStorage.getItem(RECENT_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter(function (toy) {
        return toy && typeof toy.url === 'string' && toy.url;
      }) : [];
    } catch (error) {
      return [];
    }
  }

  function saveRecent(toy) {
    try {
      var recent = readRecent().filter(function (item) {
        return item.url !== toy.url;
      });
      recent.unshift({
        id: toy.id,
        toy_id: toyIdOf(toy),
        title: toy.title || '未命名 Toy',
        url: toy.url,
        poster_url: toy.poster_url || '',
        category: toy.category || '',
        play_count: toy.play_count || 0,
        user_info: {
          name: toy.user_info && toy.user_info.name ? toy.user_info.name : '',
          face: toy.user_info && toy.user_info.face ? toy.user_info.face : ''
        }
      });
      localStorage.setItem(RECENT_KEY, JSON.stringify(recent.slice(0, MAX_RECENT)));
    } catch (error) {
      /* ignore */
    }
    renderRecent();
  }

  function renderRecent() {
    var section = $('recentSection');
    var list = $('recentList');
    var recent = readRecent();
    list.innerHTML = '';

    if (!recent.length) {
      section.hidden = true;
      return;
    }

    section.hidden = false;
    recent.forEach(function (toy) {
      var item = document.createElement('div');
      item.className = 'recent-item';

      var thumb = document.createElement('div');
      thumb.className = 'thumb';
      var poster = safeHttpUrl(toy.poster_url || '');
      if (poster) {
        var image = document.createElement('img');
        image.src = poster;
        image.alt = '';
        image.loading = 'lazy';
        image.referrerPolicy = 'no-referrer';
        image.addEventListener('error', function () {
          image.style.display = 'none';
        });
        thumb.appendChild(image);
      }

      var title = document.createElement('span');
      title.textContent = toy.title || '未命名 Toy';
      title.title = toy.title || '';

      item.appendChild(thumb);
      item.appendChild(title);
      item.addEventListener('click', function () {
        openToy(toy);
      });
      list.appendChild(item);
    });
  }

  function clearRecent() {
    try {
      localStorage.removeItem(RECENT_KEY);
    } catch (error) {
      /* ignore */
    }
    renderRecent();
  }

  /* ------------------------------------------------------------------ */
  /* cards                                                              */
  /* ------------------------------------------------------------------ */

  function openToy(toy) {
    if (!toy || !toy.url) {
      return;
    }
    saveRecent(toy);
    send({ type: 'open', url: toy.url, title: toy.title || '' });
  }

  function createCard(toy) {
    var card = document.createElement('article');
    card.className = 'card';

    var posterWrap = document.createElement('div');
    posterWrap.className = 'poster-wrap';

    var posterUrl = safeHttpUrl(toy.poster_url || '');
    if (posterUrl) {
      var image = document.createElement('img');
      image.className = 'poster';
      image.src = posterUrl;
      image.alt = '';
      image.loading = 'lazy';
      image.referrerPolicy = 'no-referrer';
      image.addEventListener('error', function () {
        image.style.display = 'none';
      });
      posterWrap.appendChild(image);
    }

    var category = document.createElement('span');
    category.className = 'cat';
    category.textContent = CATEGORY_LABELS[toy.category] || '其他';
    posterWrap.appendChild(category);
    posterWrap.appendChild(createFavoriteButton(toy));

    var play = document.createElement('span');
    play.className = 'play';
    play.textContent = '▶ ' + formatCount(toy.play_count);
    posterWrap.appendChild(play);

    var body = document.createElement('div');
    body.className = 'card-body';

    var title = document.createElement('h3');
    title.className = 'card-title';
    title.textContent = toy.title || '未命名 Toy';
    title.title = toy.title || '';
    body.appendChild(title);

    var author = document.createElement('div');
    author.className = 'author';

    var user = toy.user_info && typeof toy.user_info === 'object' ? toy.user_info : {};
    var face = safeHttpUrl(user.face || '');
    if (face) {
      var avatar = document.createElement('img');
      avatar.src = face;
      avatar.alt = '';
      avatar.loading = 'lazy';
      avatar.referrerPolicy = 'no-referrer';
      avatar.addEventListener('error', function () {
        avatar.style.display = 'none';
      });
      author.appendChild(avatar);
    }

    var authorName = document.createElement('span');
    authorName.textContent = user.name || '未知作者';
    authorName.title = user.name || '';
    author.appendChild(authorName);
    body.appendChild(author);

    card.appendChild(posterWrap);
    card.appendChild(body);
    card.addEventListener('click', function () {
      openToy(toy);
    });

    return card;
  }

  function renderSkeleton() {
    var grid = $('grid');
    for (var i = 0; i < 12; i++) {
      var card = document.createElement('div');
      card.className = 'card skeleton';
      card.innerHTML = '<div class="poster-wrap"></div><div class="card-body"><div class="sk-line"></div><div class="sk-line short"></div></div>';
      grid.appendChild(card);
    }
  }

  function showEmpty(title, text) {
    var empty = $('empty');
    empty.innerHTML = '';
    var strong = document.createElement('strong');
    strong.textContent = title;
    var body = document.createElement('div');
    body.textContent = text;
    empty.appendChild(strong);
    empty.appendChild(body);
    empty.hidden = false;
  }

  /* ------------------------------------------------------------------ */
  /* tabs and API lists                                                 */
  /* ------------------------------------------------------------------ */

  function renderChips() {
    var chips = $('chips');
    chips.innerHTML = '';
    TABS.forEach(function (tab) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip' + (state.activeKey === tab.key ? ' active' : '');
      chip.textContent = tab.label;
      chip.addEventListener('click', function () {
        switchTab(tab);
      });
      chips.appendChild(chip);
    });
  }

  function activateTab(tab) {
    state.mode = tab.mode;
    state.category = tab.category || 'ALL';
    state.activeKey = tab.key;
    state.page = 1;

    if (state.mode === 'favorites') {
      renderFavorites();
      return;
    }
    if (state.mode === 'cloud') {
      loadCloud();
      return;
    }

    state.items = [];
    state.ids = new Set();
    loadPage(true);
  }

  function switchTab(tab) {
    state.baseMode = tab.mode;
    state.baseCategory = tab.category || 'ALL';
    state.baseKey = tab.key;
    state.keyword = '';
    $('searchInput').value = '';
    $('searchClear').hidden = true;
    activateTab(tab);
    renderChips();
  }

  function doSearch() {
    var keyword = $('searchInput').value.trim();
    if (!keyword) {
      showToast('请输入搜索关键词');
      return;
    }

    state.mode = 'search';
    state.keyword = keyword;
    state.activeKey = '';
    state.page = 1;
    state.items = [];
    state.ids = new Set();
    $('searchClear').hidden = false;
    renderChips();
    loadPage(true);
  }

  function clearSearch() {
    state.keyword = '';
    $('searchInput').value = '';
    $('searchClear').hidden = true;
    activateTab({
      key: state.baseKey,
      mode: state.baseMode,
      category: state.baseCategory
    });
    renderChips();
  }

  function loadPage(reset) {
    var sequence = ++state.requestSeq;
    state.loading = true;
    var grid = $('grid');
    var loadMore = $('loadMore');

    grid.className = 'grid';

    if (reset) {
      grid.innerHTML = '';
      $('empty').hidden = true;
      $('resultInfo').textContent = '正在加载…';
      loadMore.hidden = true;
      renderSkeleton();
    } else {
      loadMore.disabled = true;
      loadMore.textContent = '加载中…';
    }

    var action;
    var params;
    if (state.mode === 'search') {
      action = 'search';
      params = { keyword: state.keyword, pn: state.page, ps: PAGE_SIZE };
    } else if (state.mode === 'recommend') {
      action = 'recommend';
      params = { page: state.page };
    } else if (state.mode === 'weekly') {
      action = 'weekly';
      params = {};
    } else {
      action = 'category';
      params = { category: state.category, pn: state.page, ps: PAGE_SIZE };
    }

    requestApi(action, params).then(function (data) {
      if (sequence !== state.requestSeq) {
        return;
      }

      var list = [];
      var total = 0;
      var hasMore = false;

      if (state.mode === 'weekly') {
        list = Array.isArray(data.items) ? data.items : [];
        total = list.length;
        hasMore = false;
      } else if (state.mode === 'recommend') {
        list = Array.isArray(data.list) ? data.list : [];
        hasMore = list.length > 0;
      } else {
        list = Array.isArray(data.list) ? data.list : [];
        total = Number(data.total) || 0;
        hasMore = state.page * PAGE_SIZE < total;
      }

      if (reset) {
        grid.innerHTML = '';
      }

      var added = 0;
      list.forEach(function (toy) {
        if (!toy || toy.id === undefined || toy.id === null) {
          return;
        }
        var id = String(toy.id);
        if (state.ids.has(id)) {
          return;
        }
        state.ids.add(id);
        state.items.push(toy);
        grid.appendChild(createCard(toy));
        added += 1;
      });

      if (state.mode === 'search') {
        $('resultInfo').textContent = '搜索 “' + state.keyword + '” · 共 ' + total + ' 个';
      } else if (state.mode === 'category') {
        $('resultInfo').textContent = (CATEGORY_LABELS[state.category] || '全部') + ' · 共 ' + total + ' 个';
      } else if (state.mode === 'recommend') {
        $('resultInfo').textContent = '今日推荐 · 第 ' + state.page + ' 页';
      } else {
        var edition = data.edition_no ? '第 ' + data.edition_no + ' 期' : '本期';
        $('resultInfo').textContent = '每周精选 · ' + edition + ' · 共 ' + total + ' 个';
      }

      state.hasMore = hasMore;
      loadMore.hidden = !hasMore;
      loadMore.disabled = false;
      loadMore.textContent = '加载更多';

      if (added === 0 && reset) {
        showEmpty('没有找到 Toy', '换一个关键词，或者点上面的分类看看。');
      }
    }).catch(function (error) {
      if (sequence !== state.requestSeq) {
        return;
      }

      if (reset) {
        grid.innerHTML = '';
        showEmpty('加载失败', error.message || '请稍后再试');
      } else {
        showToast('加载更多失败：' + (error.message || '请稍后再试'));
      }
      loadMore.disabled = false;
      loadMore.textContent = '加载更多';
      $('resultInfo').textContent = '加载失败';
    }).then(function () {
      if (sequence === state.requestSeq) {
        state.loading = false;
      }
    });
  }

  function renderFavorites() {
    var grid = $('grid');
    var loadMore = $('loadMore');
    state.requestSeq += 1;
    state.loading = false;
    state.hasMore = false;
    grid.className = 'grid';
    grid.innerHTML = '';
    loadMore.hidden = true;
    $('empty').hidden = true;

    $('resultInfo').textContent = '我的收藏 · ' + favorites.length + ' 个' +
      (hub.loggedIn ? ' · Toy Hub 已连接' : ' · 仅本机');

    if (!favorites.length) {
      showEmpty('还没有收藏', '点卡片右上角的星标，就能把 Toy 留在这里。');
      return;
    }

    favorites.forEach(function (toy) {
      grid.appendChild(createCard(toy));
    });
  }

  async function loadCloud() {
    var sequence = ++cloudSeq;
    var grid = $('grid');
    var loadMore = $('loadMore');
    state.requestSeq += 1;
    state.loading = false;
    state.hasMore = false;
    grid.className = 'save-list';
    grid.innerHTML = '';
    loadMore.hidden = true;
    $('empty').hidden = true;

    if (!hub.loggedIn) {
      $('resultInfo').textContent = '云存档 · 未登录 Toy Hub';
      showEmpty('登录 Toy Hub 后查看云存档', '云存档可选。Toy 自身的官方云存档由 B 站 / 作品作者提供，与本项目无关；这里只保存你在作品齿轮里主动备份的副本。');
      return;
    }

    $('resultInfo').textContent = '正在读取云存档…';
    try {
      var result = await requestHub('cloud', {});
      if (sequence !== cloudSeq) {
        return;
      }
      cloudItems = Array.isArray(result.items) ? result.items : [];
      grid.innerHTML = '';
      if (!cloudItems.length) {
        $('resultInfo').textContent = '云存档 · 0 个';
        showEmpty('还没有云存档', '打开任意 Toy，点右上角齿轮 → 备份 Toy 云存档。Toy 自身的官方云存档与本项目无关。');
        return;
      }

      $('resultInfo').textContent = '云存档 · ' + cloudItems.length + ' 个';
      cloudItems.forEach(function (item) {
        grid.appendChild(createCloudCard(item));
      });
    } catch (error) {
      if (sequence !== cloudSeq) {
        return;
      }
      $('resultInfo').textContent = '云存档 · 读取失败';
      grid.innerHTML = '';
      showEmpty('读取云存档失败', error.message || '请稍后再试');
    }
  }

  function createCloudCard(item) {
    var card = document.createElement('div');
    card.className = 'save-card';

    var info = document.createElement('div');
    info.style.minWidth = '0';
    info.style.flex = '1';

    var title = document.createElement('div');
    title.className = 'save-title';
    title.textContent = item.title || item.toy_id || '未命名存档';

    var meta = document.createElement('div');
    meta.className = 'save-meta';
    meta.textContent = [
      item.toy_id || '',
      formatBytes(item.size),
      formatTime(item.updated_at)
    ].filter(Boolean).join(' · ');

    info.appendChild(title);
    info.appendChild(meta);
    card.appendChild(info);

    var actions = document.createElement('div');
    actions.className = 'save-actions';

    var remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn danger';
    remove.textContent = '删除';
    remove.addEventListener('click', function () {
      var timer = cloudDeleteTimers.get(item.toy_id);
      if (remove.dataset.confirm !== '1') {
        remove.dataset.confirm = '1';
        remove.textContent = '确认删除';
        if (timer) {
          clearTimeout(timer);
        }
        cloudDeleteTimers.set(item.toy_id, setTimeout(function () {
          remove.dataset.confirm = '0';
          remove.textContent = '删除';
          cloudDeleteTimers.delete(item.toy_id);
        }, 4000));
        return;
      }

      if (timer) {
        clearTimeout(timer);
        cloudDeleteTimers.delete(item.toy_id);
      }
      remove.disabled = true;
      remove.textContent = '删除中…';
      requestHub('cloudDelete', { toyId: item.toy_id }).then(function () {
        showToast('云存档已删除');
        loadCloud();
      }).catch(function (error) {
        showToast('删除失败：' + error.message);
        remove.disabled = false;
        remove.dataset.confirm = '0';
        remove.textContent = '删除';
      });
    });
    actions.appendChild(remove);
    card.appendChild(actions);

    return card;
  }

  /* ------------------------------------------------------------------ */
  /* Toy Hub status and panel                                           */
  /* ------------------------------------------------------------------ */

  function updateHubUi() {
    var dot = $('hubStatusDot');
    var text = $('hubStatusText');
    var chip = $('hubChip');

    dot.dataset.state = hub.reachable ? 'online' : 'offline';
    text.textContent = hub.reachable ? 'HUB 在线' : 'HUB 离线';

    var label = '未登录 Toy Hub';
    if (hub.loggedIn) {
      label = hub.email || (hub.displayName ? hub.displayName + ' · B站' : 'B站账号');
    } else if (hub.email) {
      label = hub.email + ' · 离线';
    }
    chip.textContent = label;
    chip.title = label;
  }

  function applyHubStatus(status) {
    hub = Object.assign({}, hub, status || {});
    hub.biliLinks = Array.isArray(hub.biliLinks) ? hub.biliLinks : [];
    hubLoaded = true;
    updateHubUi();

    if (hub.warning) {
      showToast(hub.warning);
      hub.warning = null;
    }

    if (hub.loggedIn && !favoritesSynced) {
      favoritesSynced = true;
      syncFavorites();
    }

    if (state.mode === 'cloud' && hub.loggedIn) {
      loadCloud();
    }

    if (hub.loggedIn && hub.email) {
      $('supportModal').hidden = true;
    }

    if (!$('hubModal').hidden) {
      renderHubPanel();
    }

    maybeShowSupportPrompt();
  }

  function rebuildBaseSection() {
    var input = $('hubBaseInput');
    if (!input) {
      return;
    }
    input.value = hub.baseUrl || '';
  }

  function baseUrlSectionHtml() {
    return '<div class="hub-section">' +
      '<div class="hub-section-title"><span>连接</span><span class="badge ' + (hub.reachable ? 'green' : '') + '">' +
      (hub.reachable ? '在线' : '离线') + '</span></div>' +
      '<div class="hub-base-row">' +
      '<input id="hubBaseInput" type="url" value="' + escapeHtml(hub.baseUrl || '') + '" placeholder="http://127.0.0.1:8788">' +
      '<button class="btn ghost" id="hubBaseSave" type="button">保存</button>' +
      '</div>' +
      '<p class="hub-note">默认 <strong>http://127.0.0.1:8788</strong>。也可以填局域网 / 公网部署的 Toy Hub 地址。</p>' +
      '</div>';
  }

  function attachBaseSection() {
    var save = $('hubBaseSave');
    if (!save) {
      return;
    }
    save.addEventListener('click', function () {
      var input = $('hubBaseInput');
      if (!input) {
        return;
      }
      save.disabled = true;
      requestHub('setBaseUrl', { url: input.value }).then(function (status) {
        applyHubStatus(status);
        requestHub('support', {}).then(function (value) {
          supportInfo = normalizeSupport(value);
        }).catch(function () {
          /* ignore */
        });
        showToast('Hub 地址已保存');
      }).catch(function (error) {
        showHubError(error.message);
      }).then(function () {
        save.disabled = false;
      });
    });
  }

  function showHubError(message) {
    var target = $('hubError');
    if (target) {
      target.textContent = message || '';
    }
    if (message) {
      showToast(message);
    }
  }

  function normalizeSupport(value) {
    if (!value || typeof value !== 'object') {
    return { webpage: '', bilibili: '', message: '', project_url: '' };
    }
    return {
      webpage: typeof value.webpage === 'string' ? value.webpage : '',
      bilibili: typeof value.bilibili === 'string' ? value.bilibili : '',
      message: typeof value.message === 'string' ? value.message : '',
      project_url: typeof value.project_url === 'string' ? value.project_url : ''
    };
  }

  function renderHubPanel() {
    var body = $('hubBody');
    body.innerHTML = '';
    if (!body) {
      return;
    }

    if (hubBindMode) {
      renderBindEmailView(body);
      return;
    }
    if (!hub.loggedIn) {
      renderLoggedOutView(body);
      return;
    }
    if (!hub.email) {
      renderBiliOnlyView(body);
      return;
    }
    renderEmailAccountView(body);
  }

  function renderLoggedOutView(body) {
    if (!hubTab) {
      hubTab = 'login';
    }

    body.innerHTML =
      '<div class="tabs">' +
      '<button class="tab' + (hubTab === 'login' ? ' active' : '') + '" data-hub-tab="login" type="button">邮箱登录</button>' +
      '<button class="tab' + (hubTab === 'register' ? ' active' : '') + '" data-hub-tab="register" type="button">邮箱注册</button>' +
      '<button class="tab' + (hubTab === 'bili' ? ' active' : '') + '" data-hub-tab="bili" type="button">B 站账号</button>' +
      '</div>' +
      '<div id="hubTabBody"></div>' +
      '<div class="form-error" id="hubError"></div>' +
      baseUrlSectionHtml();

    body.querySelectorAll('[data-hub-tab]').forEach(function (button) {
      button.addEventListener('click', function () {
        hubTab = button.getAttribute('data-hub-tab');
        renderHubPanel();
      });
    });

    var tabBody = $('hubTabBody');
    if (hubTab === 'bili') {
      renderBiliLoginTab(tabBody);
    } else {
      renderEmailForm(tabBody, hubTab);
    }
    attachBaseSection();
  }

  function renderBiliLoginTab(container) {
    if (account && account.isLogin) {
      container.innerHTML =
        '<div class="hub-account-head">' +
        '<div class="avatar big" id="hubBiliAvatar"></div>' +
        '<div style="min-width:0">' +
        '<div class="hub-account-name" id="hubBiliName"></div>' +
        '<div class="hub-account-sub" id="hubBiliSub"></div>' +
        '</div>' +
        '<span class="badge amber" style="margin-left:auto">当前 B 站</span>' +
        '</div>' +
        '<div class="form-actions">' +
        '<button class="btn primary" id="hubBiliLogin" type="button">用当前 B 站账号登录 / 注册 Toy Hub</button>' +
        '<button class="btn ghost" id="hubOpenWebFromBili" type="button">打开 Hub 网页</button>' +
        '</div>' +
        '<p class="hub-note">B 站账号可以先独立存在。如果它已经绑定过邮箱，会直接进入那个联合账户。</p>';

      setAvatarElement($('hubBiliAvatar'), account.face, (account.uname || 'B').slice(0, 1));
      $('hubBiliName').textContent = account.uname || 'B站用户';
      $('hubBiliSub').textContent = 'mid: ' + (account.mid || '') + ' · Lv.' + (account.level || 0);
      $('hubBiliLogin').addEventListener('click', handleBilibiliLogin);
      $('hubOpenWebFromBili').addEventListener('click', openHubWeb);
      return;
    }

    container.innerHTML =
      '<p class="hub-note">请先在启动器中登录 B 站账号。</p>' +
      '<div class="form-actions">' +
      '<button class="btn primary" id="hubOpenBiliLogin" type="button">登录 B 站</button>' +
      '</div>';
    $('hubOpenBiliLogin').addEventListener('click', function () {
      send({ type: 'login' });
      closeSupportModal();
    });
  }

  function renderEmailForm(container, mode, bindMode) {
    var registering = mode === 'register';
    container.innerHTML =
      '<form id="hubEmailForm">' +
      '<div class="field"><label>邮箱</label><input id="hubEmail" type="email" autocomplete="email" placeholder="you@example.com" required></div>' +
      (registering
        ? '<div class="field"><label>显示名称（可选）</label><input id="hubDisplayName" type="text" autocomplete="nickname" placeholder="怎么称呼你"></div>'
        : '') +
      '<div class="field"><label>密码</label><input id="hubPassword" type="password" autocomplete="' + (registering ? 'new-password' : 'current-password') + '" placeholder="至少 6 位" required></div>' +
      '<div class="form-actions">' +
      '<button class="btn primary" id="hubSubmit" type="submit">' + (registering ? '注册并登录' : '登录') + '</button>' +
      '<button class="btn ghost" id="hubOpenWebFromForm" type="button">打开 Hub 网页</button>' +
      '</div>' +
      '</form>' +
      '<p class="hub-note">' +
      (bindMode
        ? '绑定邮箱后，当前 B 站账号和它的独立数据会合并到这个邮箱账户；之后邮箱或 B 站任一种方式登录都进入同一个账户。'
        : '邮箱账号与 B 站账号可以各自独立，绑定后两种登录方式进入同一个账户。') +
      ' 无需邮箱验证码；这是自托管个人服务。' +
      '</p>';

    $('hubEmailForm').addEventListener('submit', function (event) {
      event.preventDefault();
      var email = $('hubEmail').value.trim();
      var password = $('hubPassword').value;
      var displayName = $('hubDisplayName') ? $('hubDisplayName').value.trim() : '';
      submitEmailAccount(registering, email, password, displayName);
    });
    $('hubOpenWebFromForm').addEventListener('click', openHubWeb);
  }

  function renderBindEmailView(body) {
    body.innerHTML =
      '<div class="form-actions" style="margin-top:0;margin-bottom:14px">' +
      '<button class="btn ghost" id="hubBindBack" type="button">← 返回 B 站账号</button>' +
      '<span class="badge amber">绑定邮箱</span>' +
      '</div>' +
      '<div class="tabs">' +
      '<button class="tab' + (hubTab === 'register' ? '' : ' active') + '" data-bind-tab="login" type="button">邮箱登录</button>' +
      '<button class="tab' + (hubTab === 'register' ? ' active' : '') + '" data-bind-tab="register" type="button">邮箱注册</button>' +
      '</div>' +
      '<div id="hubTabBody"></div>' +
      '<div class="form-error" id="hubError"></div>' +
      baseUrlSectionHtml();

    body.querySelectorAll('[data-bind-tab]').forEach(function (button) {
      button.addEventListener('click', function () {
        hubTab = button.getAttribute('data-bind-tab');
        renderHubPanel();
      });
    });

    renderEmailForm($('hubTabBody'), hubTab === 'register' ? 'register' : 'login', true);
    $('hubBindBack').addEventListener('click', function () {
      hubBindMode = false;
      hubTab = 'bili';
      renderHubPanel();
    });
    attachBaseSection();
  }

  function renderBiliOnlyView(body) {
    var link = hub.biliLinks.length ? hub.biliLinks[0] : null;
    body.innerHTML =
      '<div class="hub-account-head">' +
      '<div class="avatar big" id="hubAvatar">?</div>' +
      '<div style="min-width:0">' +
      '<div class="hub-account-name" id="hubAccountName"></div>' +
      '<div class="hub-account-sub" id="hubAccountSub"></div>' +
      '</div>' +
      '<span class="badge amber" style="margin-left:auto">B 站账号</span>' +
      '</div>' +
      '<p class="hub-note">这个 B 站账号现在有独立的 Toy Hub 账户。绑定邮箱后，邮箱和 B 站两种方式都会进入同一个账户，两边的收藏和云存档会合并。</p>' +
      '<div class="hub-section" id="hubBiliLinks"></div>' +
      '<div class="form-error" id="hubError"></div>' +
      '<div class="hub-actions">' +
      '<button class="btn primary" id="hubBindEmail" type="button">绑定邮箱</button>' +
      '<button class="btn ghost" id="hubOpenWeb" type="button">打开 Hub 网页</button>' +
      '<button class="btn ghost" id="hubLogout" type="button">退出登录</button>' +
      '</div>' +
      baseUrlSectionHtml();

    $('hubAccountName').textContent = hub.displayName || (link && link.uname) || 'B 站账号';
    $('hubAccountSub').textContent = link ? ('mid: ' + link.mid + ' · ' + (link.uname || '')) : 'B 站独立账号';
    setAvatarElement($('hubAvatar'), link && link.face, (hub.displayName || 'B').slice(0, 1));
    renderBiliLinks($('hubBiliLinks'));
    $('hubBindEmail').addEventListener('click', function () {
      hubBindMode = true;
      hubTab = 'login';
      renderHubPanel();
    });
    $('hubOpenWeb').addEventListener('click', openHubWeb);
    $('hubLogout').addEventListener('click', handleHubLogout);
    attachBaseSection();
  }

  function renderEmailAccountView(body) {
    body.innerHTML =
      '<div class="hub-account-head">' +
      '<div class="avatar big" id="hubAvatar">?</div>' +
      '<div style="min-width:0">' +
      '<div class="hub-account-name" id="hubAccountName"></div>' +
      '<div class="hub-account-sub" id="hubAccountSub"></div>' +
      '</div>' +
      '<span class="badge cyan" style="margin-left:auto">邮箱账号</span>' +
      '</div>' +
      '<div class="hub-section" id="hubBiliLinks"></div>' +
      '<div class="form-error" id="hubError"></div>' +
      '<div class="hub-actions">' +
      '<button class="btn" id="hubLinkBili" type="button" style="display:none">关联当前 B 站账号</button>' +
      '<button class="btn ghost" id="hubOpenWeb" type="button">打开 Hub 网页</button>' +
      '<button class="btn ghost" id="hubLogout" type="button">退出登录</button>' +
      '</div>' +
      baseUrlSectionHtml();

    var name = hub.displayName || hub.email || 'Toy Hub 用户';
    $('hubAccountName').textContent = name;
    $('hubAccountSub').textContent = hub.email || '';
    setAvatarElement($('hubAvatar'), '', name.slice(0, 1).toUpperCase());

    renderBiliLinks($('hubBiliLinks'));
    var currentMid = account && account.isLogin ? String(account.mid) : '';
    var linked = currentMid && hub.biliLinks.some(function (link) {
      return String(link.mid) === currentMid;
    });
    var linkButton = $('hubLinkBili');
    if (account && account.isLogin && !linked) {
      linkButton.style.display = '';
      linkButton.addEventListener('click', handleLinkBilibili);
    }

    $('hubOpenWeb').addEventListener('click', openHubWeb);
    $('hubLogout').addEventListener('click', handleHubLogout);
    attachBaseSection();
  }

  function renderBiliLinks(container) {
    container.innerHTML = '';
    var title = document.createElement('div');
    title.className = 'hub-section-title';
    title.innerHTML = '<span>已联合的 B 站账号</span>';

    var count = document.createElement('span');
    count.className = 'badge' + (hub.biliLinks.length ? ' green' : '');
    count.textContent = String(hub.biliLinks.length);
    title.appendChild(count);
    container.appendChild(title);

    if (!hub.biliLinks.length) {
      var empty = document.createElement('p');
      empty.className = 'hub-note';
      empty.textContent = account && account.isLogin
        ? '还没有绑定 B 站账号。点下面的“关联当前 B 站账号”即可联合。'
        : '还没有绑定 B 站账号。登录 B 站后可以把 B 站账号和这个邮箱账号联合。';
      container.appendChild(empty);
      return;
    }

    var list = document.createElement('div');
    list.className = 'bili-link-list';
    hub.biliLinks.forEach(function (link) {
      var item = document.createElement('div');
      item.className = 'bili-link-item';

      var avatar = document.createElement('div');
      avatar.className = 'avatar small';
      setAvatarElement(avatar, link.face, (link.uname || 'B').slice(0, 1));

      var name = document.createElement('div');
      name.className = 'name';
      name.textContent = link.uname || 'B 站用户';

      var mid = document.createElement('span');
      mid.className = 'mid';
      mid.textContent = 'mid ' + link.mid;

      item.appendChild(avatar);
      item.appendChild(name);
      item.appendChild(mid);
      list.appendChild(item);
    });
    container.appendChild(list);
  }

  async function submitEmailAccount(registering, email, password, displayName) {
    if (!email || !password) {
      showHubError('请填写邮箱和密码');
      return;
    }
    var submit = $('hubSubmit');
    if (submit) {
      submit.disabled = true;
      submit.textContent = registering ? '注册中…' : '登录中…';
    }
    try {
      var status = registering
        ? await requestHub('register', { email: email, password: password, displayName: displayName })
        : await requestHub('login', { email: email, password: password });
      hubBindMode = false;
      hubTab = 'login';
      applyHubStatus(status);
      if (!$('hubModal').hidden) {
        renderHubPanel();
      }
      showToast(registering ? '注册成功' : '登录成功');
    } catch (error) {
      showHubError(error.message || '操作失败');
      if (submit) {
        submit.disabled = false;
        submit.textContent = registering ? '注册并登录' : '登录';
      }
      if (!hubBindMode) {
        renderHubPanel();
        showHubError(error.message || '操作失败');
      }
    }
  }

  async function handleBilibiliLogin() {
    if (!account || !account.isLogin) {
      showHubError('请先登录 B 站账号');
      return;
    }
    try {
      var status = await requestHub('biliLogin', {});
      applyHubStatus(status);
      if (!$('hubModal').hidden) {
        renderHubPanel();
      }
      showToast(status.email ? '已进入联合账户' : '已用 B 站账号登录 Toy Hub');
    } catch (error) {
      showHubError(error.message || 'B 站账号登录失败');
    }
  }

  async function handleLinkBilibili() {
    if (!account || !account.isLogin) {
      showHubError('请先登录 B 站账号');
      return;
    }
    try {
      var status = await requestHub('linkBili', {});
      applyHubStatus(status);
      if (!$('hubModal').hidden) {
        renderHubPanel();
      }
      showToast('B 站账号已关联，两种登录方式现在进入同一个账户');
    } catch (error) {
      showHubError(error.message || '关联失败');
    }
  }

  async function handleHubLogout() {
    try {
      var status = await requestHub('logout', {});
      favoritesSynced = false;
      hubBindMode = false;
      hubTab = 'login';
      applyHubStatus(status);
      if (!$('hubModal').hidden) {
        renderHubPanel();
      }
      showToast('已退出 Toy Hub');
    } catch (error) {
      showHubError(error.message || '退出失败');
    }
  }

  function openHubWeb() {
    requestHub('openWeb', {}).catch(function (error) {
      showToast(error.message || '无法打开 Hub 网页');
    });
  }

  function openHubPanel(options) {
    options = options || {};
    hubBindMode = !!options.bindEmail;
    if (!hub.loggedIn) {
      hubTab = options.tab || 'login';
    }
    renderHubPanel();
    $('hubModal').hidden = false;
  }

  function closeHubPanel() {
    $('hubModal').hidden = true;
  }

  /* ------------------------------------------------------------------ */
  /* support dialog                                                     */
  /* ------------------------------------------------------------------ */

  function supportWebUrl() {
    var raw = supportInfo.webpage || '';
    var base = (hub.baseUrl || 'http://127.0.0.1:8788').replace(/\/$/, '') + '/';
    if (raw) {
      try {
        var resolved = new URL(raw, base);
        if (resolved.href.replace(/\/+$/, '') === base.replace(/\/+$/, '')) {
          return AUTHOR_HOME;
        }
        return resolved.href;
      } catch (error) {
        /* ignore */
      }
    }
    if (supportInfo.bilibili) {
      return supportInfo.bilibili;
    }
    return AUTHOR_HOME;
  }

  function showSupportModal(manual) {
    var hasEmail = !!(hub.loggedIn && hub.email);
    var biliOnly = !!(hub.loggedIn && !hub.email);
    var last = Number(localStorage.getItem(HUB_PROMPT_KEY) || 0);

    if (manual !== true) {
      if (supportPromptChecked) {
        return;
      }
      supportPromptChecked = true;
      if (hasEmail) {
        return;
      }
      if (last && Date.now() - last < 7 * 24 * 60 * 60 * 1000) {
        return;
      }
      localStorage.setItem(HUB_PROMPT_KEY, String(Date.now()));
    }

    var title = '把收藏和云存档带走';
    var lead = 'Toy Hub 可以提供邮箱账号、收藏同步和云存档。完全可选，不登录也能照常搜索和游玩。';
    if (biliOnly) {
      title = '给 B 站账号也配个邮箱';
      lead = '当前 B 站账号已经有独立的 Toy Hub 账户。绑定邮箱后，邮箱和 B 站两种方式都会进入同一个账户，两边的收藏和云存档会合并。';
    } else if (hasEmail) {
      title = '支持作者（可选）';
      lead = '你的邮箱账号已经连接。关注、点赞、投币、收藏都只是支持，不是使用条件。';
    }

    $('supportTitle').textContent = title;
    $('supportLead').textContent = lead;
    $('supportMessage').textContent = supportInfo.message ||
      '关注、点赞、投币、收藏都只是支持，不是使用条件。';

    var accountButton = $('supportAccount');
    accountButton.hidden = hasEmail;
    accountButton.textContent = biliOnly ? '绑定邮箱账号' : '用邮箱 / B 站账号登录';
    $('supportModal').hidden = false;
  }

  function closeSupportModal() {
    $('supportModal').hidden = true;
  }

  function maybeShowSupportPrompt() {
    if (!hubLoaded || !firstRunAcknowledged) {
      return;
    }
    showSupportModal(false);
  }

  /* ------------------------------------------------------------------ */
  /* boot                                                               */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    $('searchBtn').addEventListener('click', doSearch);
    $('searchInput').addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        doSearch();
      }
    });
    $('searchInput').addEventListener('input', function () {
      $('searchClear').hidden = !$('searchInput').value;
    });
    $('searchClear').addEventListener('click', function () {
      $('searchInput').value = '';
      $('searchClear').hidden = true;
      if (state.mode === 'search') {
        clearSearch();
      }
    });

    $('linkBtn').addEventListener('click', function () {
      var row = $('linkRow');
      row.hidden = !row.hidden;
      if (!row.hidden) {
        $('linkInput').focus();
      }
    });
    $('linkOpen').addEventListener('click', openCustomLink);
    $('linkInput').addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        openCustomLink();
      }
    });

    $('loadMore').addEventListener('click', function () {
      if (state.loading || !state.hasMore) {
        return;
      }
      state.page += 1;
      loadPage(false);
    });

    $('clearRecent').addEventListener('click', clearRecent);
    $('hubChip').addEventListener('click', function () {
      openHubPanel({ tab: hub.loggedIn ? null : 'login' });
    });
    $('biliChip').addEventListener('click', function () {
      if (account && account.isLogin) {
        send({ type: 'account' });
      } else {
        send({ type: 'login' });
      }
    });
    $('hubClose').addEventListener('click', closeHubPanel);
    $('hubModal').addEventListener('click', function (event) {
      if (event.target === $('hubModal')) {
        closeHubPanel();
      }
    });
    $('supportDismiss').addEventListener('click', closeSupportModal);
    $('supportModal').addEventListener('click', function (event) {
      if (event.target === $('supportModal')) {
        closeSupportModal();
      }
    });
    $('supportOpenWeb').addEventListener('click', function () {
      openExternalUrl(supportWebUrl());
      closeSupportModal();
    });
    $('supportAccount').addEventListener('click', function () {
      closeSupportModal();
      openHubPanel({
        bindEmail: hub.loggedIn && !hub.email,
        tab: 'login'
      });
    });
    $('supportLink').addEventListener('click', function () {
      showSupportModal(true);
    });
    $('openHubWeb').addEventListener('click', openHubWeb);
    $('ghBtn').addEventListener('click', function () {
      openExternalUrl(supportInfo.project_url || PROJECT_URL);
    });
    $('footerDisclaimer').addEventListener('click', function () {
      $('firstRunModal').hidden = false;
    });
    $('firstRunAck').addEventListener('click', function () {
      firstRunAcknowledged = true;
      try {
        localStorage.setItem(FIRST_RUN_KEY, '1');
      } catch (error) {
        /* ignore */
      }
      $('firstRunModal').hidden = true;
      maybeShowSupportPrompt();
    });
    $('brandHome').addEventListener('click', function (event) {
      event.preventDefault();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') {
        if (!$('supportModal').hidden) {
          closeSupportModal();
        } else if (!$('hubModal').hidden) {
          closeHubPanel();
        }
      }
      if (event.key === '/' && document.activeElement !== $('searchInput')) {
        event.preventDefault();
        $('searchInput').focus();
      }
    });
  }

  function openCustomLink() {
    var input = $('linkInput');
    var value = input.value.trim();
    try {
      var url = new URL(value);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('unsupported protocol');
      }
      send({ type: 'open', url: url.href, title: url.hostname });
      input.value = '';
      $('linkRow').hidden = true;
    } catch (error) {
      showToast('请输入有效的 http / https 地址');
    }
  }

  function onHostMessage(event) {
    var message = event.data;
    if (!message || typeof message !== 'object') {
      return;
    }

    if (message.type === 'apiResult') {
      var apiPending = pendingApi.get(message.id);
      if (!apiPending) {
        return;
      }
      pendingApi.delete(message.id);
      if (message.ok) {
        apiPending.resolve(message.data || {});
      } else {
        apiPending.reject(new Error(message.error || '接口请求失败'));
      }
      return;
    }

    if (message.type === 'hubResult') {
      var hubPending = pendingHub.get(message.id);
      if (!hubPending) {
        return;
      }
      pendingHub.delete(message.id);
      if (message.ok) {
        hubPending.resolve(message.data || {});
      } else {
        hubPending.reject(new Error(message.error || 'Toy Hub 请求失败'));
      }
      return;
    }

    if (message.type === 'account') {
      updateBiliAccount(message.account);
      return;
    }

    if (message.type === 'toast') {
      showToast(message.message || '');
    }
  }

  function tickClock() {
    var target = document.getElementById('clock');
    if (!target) {
      return;
    }
    var now = new Date();
    target.textContent = now.toLocaleTimeString('zh-CN', { hour12: false });
  }

  function startClock() {
    tickClock();
    setInterval(tickClock, 1000);
  }

  function boot() {
    loadFavoritesFromStorage();
    try {
      firstRunAcknowledged = localStorage.getItem(FIRST_RUN_KEY) === '1';
    } catch (error) {
      firstRunAcknowledged = false;
    }
    bindEvents();
    startClock();
    renderChips();
    renderRecent();
    updateBiliAccount(null);
    updateHubUi();
    showEmpty('正在准备 Toy 广场…', '');

    if (!firstRunAcknowledged) {
      $('firstRunModal').hidden = false;
    }

    if (!bridge) {
      $('resultInfo').textContent = '未连接启动器';
      showEmpty('请通过启动器打开', '这个搜索页需要 BiliToy Launcher 的本地桥接。');
      return;
    }

    bridge.addEventListener('message', onHostMessage);

    send({ type: 'boot' });
    requestHub('status', {}).then(applyHubStatus).catch(function (error) {
      hubLoaded = true;
      updateHubUi();
      maybeShowSupportPrompt();
      showToast(error.message || '无法读取 Toy Hub 状态');
    });
    requestHub('support', {}).then(function (value) {
      supportInfo = normalizeSupport(value);
    }).catch(function () {
      /* server may be offline; support is optional */
    });

    state.mode = 'recommend';
    state.category = 'ALL';
    state.activeKey = 'recommend';
    state.baseMode = 'recommend';
    state.baseCategory = 'ALL';
    state.baseKey = 'recommend';
    renderChips();
    loadPage(true);
  }

  boot();
})();
