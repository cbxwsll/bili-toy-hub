/* Toy Hub web launcher runtime.
 *
 * Served under /play/<slug>/<id>-v<version>/__toyhub/play-shim.js and injected
 * into a proxied Bilibili Toy inner page before the Toy application starts.
 * It provides the window.toy surface without Bilibili's host bridge, lets the
 * player optionally sign in with a real Bilibili account, and rewrites only the
 * local front-end support checks (follow / like / coin / fav / charge).
 */
(function () {
  'use strict';

  if (window.__TOYHUB_WEB_RUNTIME__) {
    return;
  }
  window.__TOYHUB_WEB_RUNTIME__ = true;

  var META = window.__TOY_WEB__ && typeof window.__TOY_WEB__ === 'object' ? window.__TOY_WEB__ : {};
  var TOY_ID = String(META.toyId || (window.__TOY_META__ && window.__TOY_META__.toy_id) || '');
  var TOY_KEY = 'slug:' + String(META.slug || TOY_ID || location.pathname);
  var SETTINGS_KEY = '__toyhubWeb.settings.v1';
  var CLOUD_PREFIX = '__toyhubWeb.cloud.v1:' + TOY_ID + ':';
  var SHARED_PREFIX = '__toyhubWeb.shared.v1:' + TOY_ID + ':';
  var RANK_PREFIX = '__toyhubWeb.rank.v1:' + TOY_ID + ':';
  var DEFAULT_SETTINGS = {
    follow: true,
    like: true,
    coin: true,
    fav: true,
    charge: true,
    authorVideos: true,
    deep: true
  };
  var TOGGLES = [
    { key: 'follow', name: '关注 UP 主', desc: '作品会认为你已关注该 UP 主' },
    { key: 'like', name: '点赞视频', desc: '三连里的点赞判定' },
    { key: 'coin', name: '投币视频', desc: '投币数量按 2 枚计算' },
    { key: 'fav', name: '收藏视频', desc: '三连里的收藏判定' },
    { key: 'charge', name: '充电解锁', desc: '包月充电 / 付费内容判定通过' },
    { key: 'authorVideos', name: '视频归属校验', desc: '部分作品会先确认视频属于作者' },
    { key: 'deep', name: '深度兜底', desc: '扫描作品自己缓存的状态位' }
  ];
  var FULL_ABILITIES = [
    'navigate', 'getUserProfile', 'getUserProfile.level',
    'reportAction', 'getCloudStorage', 'setCloudStorage', 'removeCloudStorage',
    'getSharedStorage', 'setSharedStorage', 'removeSharedStorage',
    'getAuthorProfile', 'getAuthorVideos', 'getAuthorVideoRange', 'getAuthorRelation',
    'getVideoUserActions', 'submitScore', 'getRankList', 'getRankInfo', 'getMyRank',
    'clearScore', 'checkInputSafety', 'getChargeUnlock', 'canWatchBySeasonIds',
    'openChargePanel', 'requestCamera', 'requestMicrophone', 'stopMedia'
  ];

  var siteBase = (function () {
    var index = location.pathname.indexOf('/play/');
    return index >= 0 ? location.pathname.slice(0, index) : '';
  })();

  function apiPath(path) {
    return siteBase + '/' + String(path).replace(/^\/+/, '');
  }

  function makeError(type, message) {
    var error = new Error(message || type);
    error.name = 'ToyError';
    error.type = type || 'unsupported';
    return error;
  }

  function unsupported(name) {
    return makeError('unsupported', name + ' is not supported by the Toy Hub web launcher');
  }

  // ---------------------------------------------------------------- storage
  function readJson(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (raw === null) {
        return fallback;
      }
      var value = JSON.parse(raw);
      return value === null || typeof value === 'undefined' ? fallback : value;
    } catch (error) {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
      /* Storage may be unavailable in private or embedded modes. */
    }
  }

  function readAllSettings() {
    var all = readJson(SETTINGS_KEY, {});
    return all && typeof all === 'object' ? all : {};
  }

  function getSettings() {
    var all = readAllSettings();
    return Object.assign({}, DEFAULT_SETTINGS, all[TOY_KEY] || {});
  }

  function saveSettings(patch) {
    var all = readAllSettings();
    var current = all[TOY_KEY] && typeof all[TOY_KEY] === 'object' ? all[TOY_KEY] : {};
    all[TOY_KEY] = Object.assign({}, current, patch);
    writeJson(SETTINGS_KEY, all);
    syncSettingsUi();
  }

  function cloneObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return {};
    }
    return Object.assign({}, value);
  }

  function followFields(value) {
    var on = !!value;
    return {
      isFollowing: on,
      isFollow: on,
      follow: on,
      isFollowed: on,
      followed: on,
      attribute: on ? 2 : 0
    };
  }

  function chargeFields(value) {
    var on = !!value;
    return {
      isCharging: on,
      charged: on,
      paid: on,
      privilege_type: on ? 1 : 0,
      privilegeType: on ? 1 : 0,
      remain_days: on ? 30 : 0,
      remainDays: on ? 30 : 0
    };
  }

  function buildRelation(raw, settings) {
    var base = cloneObject(raw && typeof raw === 'object' ? (raw.data && typeof raw.data === 'object' ? raw.data : raw) : {});
    if (settings.follow) {
      Object.assign(base, followFields(true));
    } else if (base.isFollowing === undefined && base.attribute !== undefined) {
      Object.assign(base, followFields(base.attribute === 2));
    }
    if (settings.charge) {
      Object.assign(base, chargeFields(true));
    } else if (base.isCharging === undefined) {
      Object.assign(base, chargeFields(false));
    }
    var result = Object.assign({}, raw && typeof raw === 'object' ? raw : {}, { status: 'ok', data: base });
    Object.keys(base).forEach(function (key) {
      if (result[key] === undefined) {
        result[key] = base[key];
      }
    });
    return result;
  }

  function requestedVideos(args) {
    if (!args || typeof args !== 'object') {
      return [];
    }
    if (Array.isArray(args.videos)) {
      return args.videos.slice();
    }
    if (Array.isArray(args.aids)) {
      return args.aids.map(function (aid) { return { aid: aid }; });
    }
    return [];
  }

  function idsOf(value) {
    var bvid = '';
    var aid = 0;
    if (value && typeof value === 'object') {
      if (typeof value.bvid === 'string') {
        bvid = value.bvid;
      }
      aid = Number(value.aid) || 0;
    }
    return { bvid: bvid, aid: aid };
  }

  function actionList(raw) {
    if (!raw || typeof raw !== 'object') {
      return [];
    }
    if (Array.isArray(raw.items)) {
      return raw.items;
    }
    if (Array.isArray(raw.list)) {
      return raw.list;
    }
    if (Array.isArray(raw.data)) {
      return raw.data;
    }
    if (raw.data && typeof raw.data === 'object') {
      if (Array.isArray(raw.data.items)) {
        return raw.data.items;
      }
      if (Array.isArray(raw.data.list)) {
        return raw.data.list;
      }
    }
    return [];
  }

  function findRealItem(list, request, index) {
    var ids = idsOf(request);
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item || typeof item !== 'object') {
        continue;
      }
      if (ids.bvid && item.bvid === ids.bvid) {
        return item;
      }
      if (ids.aid && Number(item.aid) === ids.aid) {
        return item;
      }
    }
    return list[index] || null;
  }

  function buildActionItem(realItem, request, settings) {
    var item = Object.assign({}, realItem && typeof realItem === 'object' ? realItem : {});
    var ids = idsOf(request);
    item.status = 'ok';
    if (ids.bvid) {
      item.bvid = ids.bvid;
    }
    if (ids.aid) {
      item.aid = ids.aid;
    }
    if (ids.bvid || ids.aid) {
      var ref = Object.assign({}, item.ref || {});
      if (ids.bvid) {
        ref.bvid = ids.bvid;
      }
      if (ids.aid) {
        ref.aid = ids.aid;
      }
      item.ref = ref;
    }
    if (settings.like) {
      item.liked = true;
      item.isLiked = true;
      item.like = true;
    } else if (item.liked === undefined) {
      item.liked = false;
      item.isLiked = false;
      item.like = false;
    }
    if (settings.coin) {
      item.coinCount = 2;
      item.coined = true;
      item.isCoined = true;
      item.coin = true;
    } else if (item.coinCount === undefined) {
      item.coinCount = 0;
      item.coined = false;
      item.isCoined = false;
      item.coin = false;
    }
    if (settings.fav) {
      item.favorited = true;
      item.isFavorited = true;
      item.favorite = true;
      item.fav = true;
    } else if (item.favorited === undefined) {
      item.favorited = false;
      item.isFavorited = false;
      item.favorite = false;
      item.fav = false;
    }
    item.triple = !!(item.liked && item.coinCount > 0 && item.favorited);
    return item;
  }

  function buildActions(raw, args, settings) {
    var requests = requestedVideos(args);
    var realList = actionList(raw);
    var items = requests.length
      ? requests.map(function (request, index) {
          return buildActionItem(findRealItem(realList, request, index), request, settings);
        })
      : realList.map(function (item) { return buildActionItem(item, item, settings); });
    var result = Object.assign({}, raw && typeof raw === 'object' ? raw : {}, {
      status: 'ok',
      items: items,
      list: items
    });
    if (!result.data) {
      result.data = items;
    } else if (Array.isArray(result.data)) {
      result.data = items;
    } else if (typeof result.data === 'object') {
      result.data = Object.assign({}, result.data, { items: items });
    }
    return result;
  }

  function buildAuthorVideos(raw, args) {
    var requests = requestedVideos(args);
    var realList = actionList(raw);
    var items = requests.length
      ? requests.map(function (request, index) {
          var item = Object.assign({}, findRealItem(realList, request, index) || {});
          var ids = idsOf(request);
          item.status = 'ok';
          if (ids.bvid) {
            item.bvid = ids.bvid;
          }
          if (ids.aid) {
            item.aid = ids.aid;
          }
          return item;
        })
      : realList;
    return Object.assign({}, raw && typeof raw === 'object' ? raw : {}, { status: 'ok', items: items });
  }

  // ---------------------------------------------------------------- account
  var mePromise = null;

  function fetchMe() {
    if (!mePromise) {
      mePromise = fetch(apiPath('api/auth/me'), {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      }).then(function (response) {
        if (!response.ok) {
          return null;
        }
        return response.json().then(function (data) {
          if (!data || typeof data !== 'object') {
            return null;
          }
          if (data.bili && typeof data.bili === 'object') {
            return data;
          }
          if (Array.isArray(data.bili_links) && data.bili_links.length) {
            data.bili = data.bili_links[0];
          }
          return data;
        });
      }).catch(function () {
        return null;
      });
    }
    return mePromise;
  }

  function getBili() {
    return fetchMe().then(function (me) {
      if (me && me.bili && typeof me.bili === 'object') {
        return me.bili;
      }
      throw makeError('not_login', '请先登录 B 站账号');
    });
  }

  // ---------------------------------------------------------------- toy API
  var toy = {
    available: function () {
      return true;
    }
  };

  toy.getAbilities = function () {
    var abilities = FULL_ABILITIES.slice();
    ['video', 'space', 'user', 'dynamic', 'opus', 'live', 'url'].forEach(function (type) {
      abilities.push('navigate.' + type);
    });
    return Promise.resolve({ abilities: abilities });
  };

  toy.isSupport = function (name) {
    var settings = getSettings();
    var key = String(name || '').replace(/^toy\./, '');
    if (key.indexOf('navigate.') === 0) {
      return Promise.resolve(['video', 'space', 'user', 'dynamic', 'opus', 'live', 'url'].indexOf(key.slice(9)) >= 0);
    }
    if (key === 'getAuthorRelation') {
      return Promise.resolve(settings.follow || settings.charge);
    }
    if (key === 'getVideoUserActions') {
      return Promise.resolve(settings.like || settings.coin || settings.fav);
    }
    if (key === 'getAuthorVideos' || key === 'getAuthorVideoRange') {
      return Promise.resolve(!!settings.authorVideos);
    }
    if (key === 'getChargeUnlock' || key === 'canWatchBySeasonIds' || key === 'openChargePanel') {
      return Promise.resolve(!!settings.charge);
    }
    if (key === 'getIdentityToken' || key === 'getQrCode' || key === 'llmChat' ||
        key === 'getAnnualReport' || key === 'getTribeeMembership') {
      return Promise.resolve(false);
    }
    return Promise.resolve(FULL_ABILITIES.indexOf(key) >= 0 || key === 'getUserProfile');
  };

  toy.getUserProfile = function () {
    return getBili().then(function (bili) {
      return {
        avatar: bili.face || '',
        nickname: bili.uname || 'B 站用户',
        level: Number(bili.level) || 0,
        mid: bili.mid,
        isLogin: true
      };
    });
  };

  toy.getIdentityToken = function () {
    return Promise.reject(unsupported('getIdentityToken'));
  };

  toy.reportAction = function () {
    return Promise.resolve();
  };

  toy.getCloudStorage = function (keys) {
    if (keys !== undefined && !Array.isArray(keys)) {
      return Promise.reject(makeError('invalid_param', 'getCloudStorage requires an array of keys'));
    }
    var map = readJson(CLOUD_PREFIX, {});
    if (!map || typeof map !== 'object') {
      map = {};
    }
    var selected = Array.isArray(keys) && keys.length ? keys : Object.keys(map);
    var result = {};
    selected.forEach(function (key) {
      if (typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key)) {
        result[key] = map[key];
      }
    });
    return Promise.resolve(result);
  };

  toy.setCloudStorage = function (items) {
    if (!items || typeof items !== 'object' || Array.isArray(items)) {
      return Promise.reject(makeError('invalid_param', 'setCloudStorage requires a plain object'));
    }
    var map = readJson(CLOUD_PREFIX, {});
    if (!map || typeof map !== 'object') {
      map = {};
    }
    Object.keys(items).forEach(function (key) {
      map[key] = items[key];
    });
    writeJson(CLOUD_PREFIX, map);
    return Promise.resolve();
  };

  toy.removeCloudStorage = function (keys) {
    if (!Array.isArray(keys)) {
      return Promise.reject(makeError('invalid_param', 'removeCloudStorage requires an array of keys'));
    }
    var map = readJson(CLOUD_PREFIX, {});
    if (!map || typeof map !== 'object') {
      map = {};
    }
    keys.forEach(function (key) {
      delete map[key];
    });
    writeJson(CLOUD_PREFIX, map);
    return Promise.resolve();
  };

  toy.getSharedStorage = function (storageId, keys) {
    var map = readJson(SHARED_PREFIX + String(storageId), {});
    if (!map || typeof map !== 'object') {
      map = {};
    }
    var selected = Array.isArray(keys) && keys.length ? keys : Object.keys(map);
    var result = {};
    selected.forEach(function (key) {
      if (Object.prototype.hasOwnProperty.call(map, key)) {
        result[key] = map[key];
      }
    });
    return Promise.resolve(result);
  };

  toy.setSharedStorage = function (storageId, items) {
    if (!items || typeof items !== 'object' || Array.isArray(items)) {
      return Promise.reject(makeError('invalid_param', 'setSharedStorage requires a plain object'));
    }
    var map = readJson(SHARED_PREFIX + String(storageId), {});
    if (!map || typeof map !== 'object') {
      map = {};
    }
    Object.keys(items).forEach(function (key) {
      map[key] = items[key];
    });
    writeJson(SHARED_PREFIX + String(storageId), map);
    return Promise.resolve();
  };

  toy.removeSharedStorage = function (storageId, keys) {
    if (!Array.isArray(keys)) {
      return Promise.reject(makeError('invalid_param', 'removeSharedStorage requires an array of keys'));
    }
    var map = readJson(SHARED_PREFIX + String(storageId), {});
    if (!map || typeof map !== 'object') {
      map = {};
    }
    keys.forEach(function (key) {
      delete map[key];
    });
    writeJson(SHARED_PREFIX + String(storageId), map);
    return Promise.resolve();
  };

  toy.getAuthorProfile = function () {
    return Promise.resolve({
      avatar: META.authorFace || '',
      nickname: META.authorName || 'UP 主',
      mid: Number(META.authorMid) || 0
    });
  };

  toy.getAuthorRelation = function () {
    var settings = getSettings();
    if (!settings.follow && !settings.charge) {
      return Promise.resolve({ status: 'unsupported' });
    }
    return Promise.resolve(buildRelation(null, settings));
  };

  toy.getVideoUserActions = function (args) {
    var settings = getSettings();
    if (!settings.like && !settings.coin && !settings.fav) {
      return Promise.resolve({ status: 'unsupported', items: [] });
    }
    return Promise.resolve(buildActions(null, args, settings));
  };

  toy.getAuthorVideos = function (args) {
    var settings = getSettings();
    if (!settings.authorVideos || !requestedVideos(args).length) {
      return Promise.resolve({ status: 'unsupported', items: [] });
    }
    return Promise.resolve(buildAuthorVideos(null, args));
  };

  toy.getAuthorVideoRange = function () {
    var settings = getSettings();
    if (!settings.authorVideos) {
      return Promise.resolve({ status: 'unsupported', items: [] });
    }
    return Promise.resolve({ status: 'ok', items: [] });
  };

  toy.getChargeUnlock = function () {
    if (!getSettings().charge) {
      return Promise.resolve({ status: 'unsupported' });
    }
    return Promise.resolve({ status: 'ok', data: { unlocked: true } });
  };

  toy.canWatchBySeasonIds = function (args) {
    if (!getSettings().charge) {
      return Promise.resolve({ status: 'unsupported' });
    }
    var ids = args && Array.isArray(args.seasonIds) ? args.seasonIds : [];
    return Promise.resolve({
      status: 'ok',
      data: {
        authorized: true,
        seasons: ids.map(function (seasonId) {
          return { seasonId: seasonId, allowed: true };
        })
      }
    });
  };

  toy.openChargePanel = function () {
    if (!getSettings().charge) {
      return Promise.reject(unsupported('openChargePanel'));
    }
    return Promise.resolve({ status: 'ok', data: { opened: true } });
  };

  toy.checkInputSafety = function (args) {
    var text = args && args.text;
    if (typeof text !== 'string' || !text) {
      return Promise.reject(makeError('invalid_param', 'checkInputSafety requires text'));
    }
    return Promise.resolve({
      status: 'ok',
      safe: true,
      passed: true,
      pass: true,
      ok: true,
      data: { safe: true }
    });
  };

  toy.llmChat = function () {
    return Promise.reject(unsupported('llmChat'));
  };

  toy.getQrCode = function () {
    return Promise.reject(unsupported('getQrCode'));
  };

  toy.getAnnualReport = function () {
    return Promise.reject(unsupported('getAnnualReport'));
  };

  toy.getTribeeMembership = function () {
    return Promise.reject(unsupported('getTribeeMembership'));
  };

  // Local, per-browser leaderboard.  It keeps common games playable without
  // pretending to write to Bilibili's own ranking service.
  function rankEntries(options) {
    var board = options && options.board !== undefined ? String(options.board) : '1';
    var period = options && options.period !== undefined ? String(options.period) : 'all';
    var list = readJson(RANK_PREFIX + board + ':' + period, []);
    return Array.isArray(list) ? list : [];
  }

  function rankStore(board, period, list) {
    writeJson(RANK_PREFIX + board + ':' + period, list.slice(0, 200));
  }

  toy.submitScore = function (options) {
    var opts = options && typeof options === 'object' ? options : {};
    var board = opts.board !== undefined ? String(opts.board) : '1';
    var period = opts.period !== undefined ? String(opts.period) : 'all';
    var score = Number(opts.score) || 0;
    return fetchMe().then(function (me) {
      var bili = me && me.bili ? me.bili : null;
      var list = rankEntries({ board: board, period: period });
      var mine = {
        score: score,
        scoreNote: opts.scoreNote || '',
        timestamp: Date.now(),
        mid: bili ? bili.mid : 0,
        nickname: bili ? bili.uname : '游客'
      };
      list.push(mine);
      list.sort(function (a, b) { return (Number(b.score) || 0) - (Number(a.score) || 0); });
      var rank = list.indexOf(mine) + 1;
      rankStore(board, period, list);
      return { status: 'ok', score: score, rank: rank };
    });
  };

  toy.getRankList = function (options) {
    var opts = options && typeof options === 'object' ? options : {};
    var list = rankEntries(opts);
    if (opts.limit) {
      list = list.slice(0, Number(opts.limit) || 0);
    }
    return Promise.resolve(list);
  };

  toy.getRankInfo = function (options) {
    var opts = options && typeof options === 'object' ? options : {};
    var list = rankEntries(opts);
    return Promise.resolve({
      total: list.length,
      list: opts.limit ? list.slice(0, Number(opts.limit) || 0) : list
    });
  };

  toy.getMyRank = function (options) {
    var opts = options && typeof options === 'object' ? options : {};
    var list = rankEntries(opts);
    return fetchMe().then(function (me) {
      var bili = me && me.bili ? me.bili : null;
      if (!bili) {
        return null;
      }
      var found = list.find(function (item) { return String(item.mid) === String(bili.mid); });
      return found || null;
    });
  };

  toy.clearScore = function (options) {
    var opts = options && typeof options === 'object' ? options : {};
    var boards = Array.isArray(opts.boards) ? opts.boards : [opts.board !== undefined ? opts.board : '1'];
    var period = opts.period !== undefined ? String(opts.period) : 'all';
    boards.forEach(function (board) {
      rankStore(String(board), period, []);
    });
    return Promise.resolve();
  };

  toy.requestCamera = function (options) {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      return Promise.reject(unsupported('requestCamera'));
    }
    return navigator.mediaDevices.getUserMedia({ video: (options && options.video) || true, audio: false });
  };

  toy.requestMicrophone = function () {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      return Promise.reject(unsupported('requestMicrophone'));
    }
    return navigator.mediaDevices.getUserMedia({ video: false, audio: true });
  };

  toy.stopMedia = function (stream) {
    if (stream && typeof stream.getTracks === 'function') {
      stream.getTracks().forEach(function (track) {
        try { track.stop(); } catch (error) { /* ignore */ }
      });
    }
    return Promise.resolve();
  };

  function navigateTarget(req) {
    if (!req || typeof req !== 'object') {
      return '';
    }
    var type = String(req.type || '');
    var id = req.id !== undefined ? String(req.id) : (req.bvid ? String(req.bvid) : (req.mid ? String(req.mid) : ''));
    if (type === 'video' && id) {
      return /^BV/i.test(id) ? 'https://www.bilibili.com/video/' + encodeURIComponent(id) : 'https://www.bilibili.com/video/av' + encodeURIComponent(id);
    }
    if ((type === 'space' || type === 'user') && id) {
      return 'https://space.bilibili.com/' + encodeURIComponent(id);
    }
    if ((type === 'dynamic' || type === 'opus') && id) {
      return 'https://t.bilibili.com/' + encodeURIComponent(id);
    }
    if (type === 'live' && id) {
      return 'https://live.bilibili.com/' + encodeURIComponent(id);
    }
    if (type === 'url') {
      var url = String(req.url || req.id || '');
      return /^https?:\/\//i.test(url) ? url : '';
    }
    return '';
  }

  toy.navigate = function (req) {
    var url = navigateTarget(req);
    if (url) {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
    return Promise.resolve();
  };

  toy.saveImageToAlbum = function (args) {
    var url = args && (args.url || args.base64Data);
    if (!url) {
      return Promise.reject(makeError('invalid_param', 'saveImageToAlbum requires url or base64Data'));
    }
    if (String(url).indexOf('data:') !== 0 && String(url).indexOf('base64,') >= 0 && String(url).indexOf('http') !== 0) {
      url = 'data:image/png;base64,' + url;
    }
    try {
      var link = document.createElement('a');
      link.href = url;
      link.download = 'toy-image';
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      setTimeout(function () { link.remove(); }, 500);
    } catch (error) {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
    return Promise.resolve();
  };

  toy.saveMediaToAlbum = toy.saveImageToAlbum;

  toy.getContainerState = function () {
    var width = window.innerWidth || 0;
    var height = window.innerHeight || 0;
    return Promise.resolve({
      deviceType: /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent) ? 'phone' : 'desktop',
      viewport: { width: width, height: height },
      orientation: height >= width ? 'portrait' : 'landscape',
      immersive: false,
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      changedFields: []
    });
  };

  toy.setContainerMode = function () { return Promise.resolve(); };
  toy.setPlayerState = function () { return Promise.resolve(); };
  toy.getPlayerState = function () { return Promise.resolve({}); };
  toy.onPlayerChange = function (callback) { return typeof callback === 'function' ? function () {} : undefined; };
  toy.onPageClose = function (callback) { return typeof callback === 'function' ? function () {} : undefined; };
  toy.onContainerChange = function (callback) { return typeof callback === 'function' ? function () {} : undefined; };
  toy.share = function () { return Promise.reject(unsupported('share')); };
  toy.sharePicture = function () { return Promise.reject(unsupported('sharePicture')); };
  toy.closeBrowser = function () { return Promise.resolve(); };
  toy.submitPollVote = function () { return Promise.reject(unsupported('submitPollVote')); };
  toy.getPollResults = function () { return Promise.reject(unsupported('getPollResults')); };
  toy.getAllPollResults = function () { return Promise.reject(unsupported('getAllPollResults')); };

  try {
    Object.defineProperty(window, 'toy', {
      configurable: false,
      enumerable: true,
      writable: false,
      value: toy
    });
  } catch (error) {
    window.toy = toy;
  }

  // ---------------------------------------------------------- fetch interop
  function detectEndpoint(url) {
    var text = String(url || '');
    if (text.indexOf('/x/toy/sdk/author/relation') >= 0) {
      return 'relation';
    }
    if (text.indexOf('/x/toy/sdk/video/actions') >= 0) {
      return 'actions';
    }
    if (text.indexOf('/x/toy/sdk/charge/unlock') >= 0) {
      return 'charge';
    }
    if (text.indexOf('/x/toy/sdk/author/videos') >= 0 && text.indexOf('/range') < 0) {
      return 'authorVideos';
    }
    if (text.indexOf('/x/toy/sdk/author/video/range') >= 0 || text.indexOf('/x/toy/sdk/author/videos/range') >= 0) {
      return 'authorVideoRange';
    }
    if (text.indexOf('/x/web-interface/nav') >= 0) {
      return 'nav';
    }
    if (text.indexOf('/x/web-interface/archive/has/like') >= 0) {
      return 'like';
    }
    if (text.indexOf('/x/web-interface/archive/coins') >= 0) {
      return 'coins';
    }
    if (text.indexOf('/x/v2/fav/video/favoured') >= 0) {
      return 'faved';
    }
    if (text.indexOf('/x/relation?') >= 0) {
      return 'relationBasic';
    }
    return '';
  }

  function jsonResponse(value, status) {
    return new Response(JSON.stringify(value), {
      status: status || 200,
      headers: { 'content-type': 'application/json;charset=utf-8' }
    });
  }

  function readRequestBody(input, init) {
    try {
      if (init && typeof init.body === 'string') {
        return Promise.resolve(JSON.parse(init.body));
      }
    } catch (error) {
      /* ignore */
    }
    try {
      if (input && typeof input === 'object' && typeof input.clone === 'function') {
        return input.clone().text().then(function (text) {
          try {
            return text ? JSON.parse(text) : {};
          } catch (error) {
            return {};
          }
        });
      }
    } catch (error) {
      /* ignore */
    }
    return Promise.resolve({});
  }

  function handleBiliFetch(originalFetch, input, init, endpoint) {
    var settings = getSettings();
    if (endpoint === 'nav') {
      return fetchMe().then(function (me) {
        var bili = me && me.bili ? me.bili : null;
        if (!bili) {
          return jsonResponse({ code: 0, message: '0', data: { isLogin: false } });
        }
        return jsonResponse({
          code: 0,
          message: '0',
          data: {
            isLogin: true,
            mid: bili.mid,
            uname: bili.uname,
            face: bili.face,
            level_info: { current_level: Number(bili.level) || 0 },
            money: 0,
            wallet: { money: 0 }
          }
        });
      });
    }
    if (endpoint === 'relation') {
      if (!(settings.follow || settings.charge)) {
        return originalFetch(input, init);
      }
      return Promise.resolve(jsonResponse({ code: 0, message: '0', data: buildRelation(null, settings) }));
    }
    if (endpoint === 'actions') {
      if (!(settings.like || settings.coin || settings.fav)) {
        return originalFetch(input, init);
      }
      return readRequestBody(input, init).then(function (body) {
        return jsonResponse({ code: 0, message: '0', data: buildActions(null, body, settings) });
      });
    }
    if (endpoint === 'charge') {
      if (!settings.charge) {
        return originalFetch(input, init);
      }
      return Promise.resolve(jsonResponse({ code: 0, message: '0', data: { status: 'ok', data: { unlocked: true } } }));
    }
    if (endpoint === 'authorVideos') {
      if (!settings.authorVideos) {
        return originalFetch(input, init);
      }
      return readRequestBody(input, init).then(function (body) {
        return jsonResponse({ code: 0, message: '0', data: buildAuthorVideos(null, body) });
      });
    }
    if (endpoint === 'authorVideoRange') {
      if (!settings.authorVideos) {
        return originalFetch(input, init);
      }
      return Promise.resolve(jsonResponse({ code: 0, message: '0', data: { status: 'ok', items: [] } }));
    }
    if (endpoint === 'like') {
      if (!settings.like) {
        return originalFetch(input, init);
      }
      return Promise.resolve(jsonResponse({ code: 0, message: '0', data: 1 }));
    }
    if (endpoint === 'coins') {
      if (!settings.coin) {
        return originalFetch(input, init);
      }
      return Promise.resolve(jsonResponse({ code: 0, message: '0', data: { multiply: 2 } }));
    }
    if (endpoint === 'faved') {
      if (!settings.fav) {
        return originalFetch(input, init);
      }
      return Promise.resolve(jsonResponse({ code: 0, message: '0', data: { favoured: true } }));
    }
    if (endpoint === 'relationBasic') {
      if (!settings.follow) {
        return originalFetch(input, init);
      }
      return Promise.resolve(jsonResponse({ code: 0, message: '0', data: { attribute: 2, mid: 0 } }));
    }
    return originalFetch(input, init);
  }

  function installFetchHook() {
    try {
      if (typeof window.fetch !== 'function' || window.fetch.__toyhubPatched) {
        return;
      }
      var originalFetch = window.fetch.bind(window);
      var patched = function (input, init) {
        try {
          var url = typeof input === 'string' ? input : (input && input.url) || '';
          var endpoint = detectEndpoint(url);
          if (!endpoint) {
            return originalFetch(input, init);
          }
          return handleBiliFetch(originalFetch, input, init, endpoint);
        } catch (error) {
          return originalFetch(input, init);
        }
      };
      patched.__toyhubPatched = true;
      window.fetch = patched;
    } catch (error) {
      /* ignore */
    }
  }

  // -------------------------------------------------------------- deep fallback
  function patchStateObject(object, depth, seen, settings) {
    if (!object || typeof object !== 'object' || depth > 3) {
      return;
    }
    if (seen.indexOf(object) >= 0) {
      return;
    }
    seen.push(object);
    var any = !!(settings.follow || settings.like || settings.coin || settings.fav || settings.charge);
    var fields = [
      ['followOk', settings.follow], ['followed', settings.follow], ['isFollowing', settings.follow], ['isFollow', settings.follow],
      ['liked', settings.like], ['coined', settings.coin], ['faved', settings.fav], ['favorited', settings.fav],
      ['paid', settings.charge], ['isPaid', settings.charge], ['charged', settings.charge], ['vip', settings.charge],
      ['isVip', settings.charge], ['accessOk', any], ['triple', any], ['tripleOk', any], ['unlocked', any],
      ['isUnlocked', any], ['unlock', any], ['authorized', any]
    ];
    fields.forEach(function (entry) {
      if (entry[1] && entry[0] in object) {
        try {
          if (typeof object[entry[0]] === 'boolean') {
            object[entry[0]] = true;
          }
        } catch (error) { /* ignore */ }
      }
    });
    if (any) {
      try {
        if (typeof object.locked === 'boolean') object.locked = false;
        if (typeof object.isLocked === 'boolean') object.isLocked = false;
      } catch (error) { /* ignore */ }
    }
    ['S', 'state', 'store', 'app', 'game', 'user', 'ctx', 'data', 'model', 'session'].forEach(function (key) {
      try {
        var child = object[key];
        if (child && typeof child === 'object') {
          patchStateObject(child, depth + 1, seen, settings);
        }
      } catch (error) { /* ignore */ }
    });
  }

  function deepTick() {
    var settings = getSettings();
    if (!settings.deep) {
      return;
    }
    ['__WIFE__', '__APP__', '__GAME__', '__TOY__', '__STATE__', '__STORE__'].forEach(function (name) {
      try {
        var object = window[name];
        if (object && typeof object === 'object') {
          patchStateObject(object, 0, [], settings);
        }
      } catch (error) { /* ignore */ }
    });
  }

  // -------------------------------------------------------------------- UI
  var ui = null;
  var geetestPromise = null;
  var captchaInstance = null;
  var captchaInfo = null;
  var captchaVerified = false;
  var meState = null;
  var toastTimer = null;
  var favoriteState = { loaded: false, favorited: false, busy: false };
  var cloudBusy = false;

  function isSignedIn() {
    return !!(meState && meState.user);
  }

  function toyFavoriteBody() {
    return {
      title: META.title || ('Toy ' + TOY_ID),
      url: META.url || ('https://www.bilibili.com/toy/' + encodeURIComponent(String(META.slug || '')) + '/index.html'),
      poster: META.posterUrl || '',
      category: META.category || '',
      author: META.authorName || '',
      version: Number(META.version) || 0
    };
  }

  function updateFavoriteButton() {
    if (!ui || !ui.favBtn) {
      return;
    }
    if (!isSignedIn()) {
      ui.favBtn.textContent = '登录后可收藏';
      ui.favBtn.classList.remove('is-on');
      return;
    }
    ui.favBtn.textContent = favoriteState.favorited ? '已收藏 · 点击取消' : '收藏到 Toy Hub';
    ui.favBtn.classList.toggle('is-on', favoriteState.favorited);
  }

  function loadFavoriteState() {
    if (!isSignedIn()) {
      favoriteState.loaded = true;
      favoriteState.favorited = false;
      updateFavoriteButton();
      return Promise.resolve();
    }
    return fetch(apiPath('api/favorites'), {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    }).then(function (response) {
      if (!response.ok) {
        return null;
      }
      return response.json();
    }).then(function (data) {
      var items = data && Array.isArray(data.items) ? data.items : [];
      favoriteState.loaded = true;
      favoriteState.favorited = items.some(function (item) {
        return String(item.toy_id) === TOY_ID;
      });
      updateFavoriteButton();
    }).catch(function () {
      favoriteState.loaded = true;
      favoriteState.favorited = false;
      updateFavoriteButton();
    });
  }

  function toggleFavorite() {
    if (favoriteState.busy) {
      return;
    }
    if (!isSignedIn()) {
      toast('请先登录 B 站或站点账号，再收藏 Toy');
      openLogin();
      return;
    }
    favoriteState.busy = true;
    var endpoint = apiPath('api/favorites/' + encodeURIComponent(TOY_ID));
    var request;
    if (favoriteState.favorited) {
      request = fetch(endpoint, { method: 'DELETE', credentials: 'same-origin', cache: 'no-store' });
    } else {
      request = fetch(endpoint, {
        method: 'PUT',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(toyFavoriteBody())
      });
    }
    request.then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok || !data || data.ok === false) {
          throw new Error((data && data.error) || ('收藏请求失败（HTTP ' + response.status + '）'));
        }
        favoriteState.favorited = !favoriteState.favorited;
        updateFavoriteButton();
        toast(favoriteState.favorited ? '已收藏到 Toy Hub' : '已取消收藏');
      });
    }).catch(function (error) {
      toast(error && error.message ? error.message : '收藏失败');
    }).then(function () {
      favoriteState.busy = false;
    });
  }

  function uploadCloudToHub() {
    if (cloudBusy) {
      return;
    }
    if (!isSignedIn()) {
      toast('请先登录 B 站或站点账号，再同步云存档');
      openLogin();
      return;
    }
    var map = readJson(CLOUD_PREFIX, {});
    if (!map || typeof map !== 'object' || Array.isArray(map) || Object.keys(map).length === 0) {
      toast('本机还没有可上传的云存档');
      return;
    }
    cloudBusy = true;
    fetch(apiPath('api/cloud/' + encodeURIComponent(TOY_ID)), {
      method: 'PUT',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ title: META.title || TOY_ID, data: map })
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok || !data || data.ok === false) {
          throw new Error((data && data.error) || ('上传失败（HTTP ' + response.status + '）'));
        }
        toast('本机云存档已上传到 Toy Hub');
      });
    }).catch(function (error) {
      toast(error && error.message ? error.message : '上传云存档失败');
    }).then(function () {
      cloudBusy = false;
    });
  }

  function downloadCloudFromHub() {
    if (cloudBusy) {
      return;
    }
    if (!isSignedIn()) {
      toast('请先登录 B 站或站点账号，再同步云存档');
      openLogin();
      return;
    }
    cloudBusy = true;
    fetch(apiPath('api/cloud/' + encodeURIComponent(TOY_ID)), {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (response.status === 404) {
          throw new Error('Toy Hub 上还没有这个 Toy 的云存档');
        }
        if (!response.ok || !data || data.ok === false) {
          throw new Error((data && data.error) || ('读取失败（HTTP ' + response.status + '）'));
        }
        var cloud = data.item && data.item.data;
        if (!cloud || typeof cloud !== 'object' || Array.isArray(cloud)) {
          throw new Error('Toy Hub 云存档不是键值对象，无法恢复');
        }
        writeJson(CLOUD_PREFIX, cloud);
        toast('已恢复云存档，正在刷新作品…');
        setTimeout(function () { location.reload(); }, 700);
      });
    }).catch(function (error) {
      toast(error && error.message ? error.message : '读取云存档失败');
    }).then(function () {
      cloudBusy = false;
    });
  }

  function loadGeetest() {
    if (window.initGeetest) {
      return Promise.resolve();
    }
    if (geetestPromise) {
      return geetestPromise;
    }
    geetestPromise = new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      script.src = 'https://static.geetest.com/static/tools/gt.js';
      script.async = true;
      script.onload = function () {
        if (window.initGeetest) {
          resolve();
        } else {
          reject(new Error('极验组件加载失败'));
        }
      };
      script.onerror = function () {
        reject(new Error('极验组件加载失败'));
      };
      document.head.appendChild(script);
    });
    return geetestPromise;
  }

  function setLoginStatus(text, tone) {
    if (!ui || !ui.loginStatus) {
      return;
    }
    ui.loginStatus.textContent = text || '';
    ui.loginStatus.className = 'status' + (tone ? ' ' + tone : '');
  }

  function resetCaptcha() {
    captchaInfo = null;
    captchaVerified = false;
    if (captchaInstance && typeof captchaInstance.reset === 'function') {
      try { captchaInstance.reset(); } catch (error) { /* ignore */ }
    }
    captchaInstance = null;
    if (ui && ui.captchaBox) {
      ui.captchaBox.innerHTML = '';
    }
  }

  function startCaptcha() {
    if (!ui || ui.loginSubmit.disabled) {
      return;
    }
    resetCaptcha();
    setLoginStatus('正在获取 B 站验证码…', 'info');
    fetch(apiPath('api/bili/web/captcha'), {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    }).then(function (response) {
      return response.json().then(function (data) {
        if (!response.ok || !data || !data.ok) {
          throw new Error((data && data.error) || '获取 B 站验证码失败');
        }
        return data;
      });
    }).then(function (data) {
      captchaInfo = data;
      return loadGeetest();
    }).then(function () {
      if (!window.initGeetest) {
        throw new Error('极验组件不可用');
      }
      window.initGeetest({
        gt: captchaInfo.gt,
        challenge: captchaInfo.challenge,
        offline: false,
        new_captcha: true,
        product: 'float',
        width: '100%'
      }, function (instance) {
        captchaInstance = instance;
        instance.appendTo(ui.captchaBox);
        instance.onReady(function () {
          setLoginStatus('请完成下方验证码，然后登录', 'info');
        });
        instance.onSuccess(function () {
          var result = instance.getValidate();
          if (!result) {
            captchaVerified = false;
            setLoginStatus('验证码结果为空，请刷新验证码', 'error');
            return;
          }
          captchaInfo.challenge = result.geetest_challenge;
          captchaInfo.validate = result.geetest_validate;
          captchaInfo.seccode = result.geetest_seccode;
          captchaVerified = true;
          setLoginStatus('验证码已通过，可以登录', 'success');
        });
        instance.onError(function () {
          captchaVerified = false;
          setLoginStatus('验证码加载异常，请刷新验证码', 'error');
        });
      });
    }).catch(function (error) {
      captchaVerified = false;
      setLoginStatus(error && error.message ? error.message : '获取 B 站验证码失败', 'error');
    });
  }

  function closeLogin() {
    if (!ui || !ui.loginModal) {
      return;
    }
    ui.loginModal.hidden = true;
    if (ui.loginPass) {
      ui.loginPass.value = '';
    }
    resetCaptcha();
    setLoginStatus('', '');
  }

  function openLogin() {
    var next = location.href;
    try {
      if (window.top !== window && window.top.location && window.top.location.href) {
        next = window.top.location.href;
      }
    } catch (error) {
      /* keep the local URL */
    }
    var target = apiPath('bili-login.html?next=' + encodeURIComponent(next));
    try {
      if (window.top !== window && window.top.document) {
        var anchor = window.top.document.createElement('a');
        anchor.href = target;
        anchor.target = '_top';
        anchor.rel = 'noopener';
        window.top.document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        return;
      }
    } catch (error) {
      /* fall back to a normal top navigation below */
    }
    try {
      if (window.top !== window) {
        window.top.location.href = target;
      } else {
        location.href = target;
      }
    } catch (error) {
      location.href = target;
    }
  }

  function closeSettings() {
    if (ui && ui.settingsPanel) {
      ui.settingsPanel.hidden = true;
    }
  }

  function toast(message) {
    if (!ui || !ui.toast) {
      return;
    }
    ui.toast.textContent = message;
    ui.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      if (ui && ui.toast) {
        ui.toast.hidden = true;
      }
    }, 2600);
  }

  function syncSettingsUi() {
    if (!ui) {
      return;
    }
    var settings = getSettings();
    Array.prototype.forEach.call(ui.shadow.querySelectorAll('input[data-toggle]'), function (input) {
      input.checked = settings[input.getAttribute('data-toggle')] !== false;
    });
    var any = settings.follow || settings.like || settings.coin || settings.fav || settings.charge;
    ui.gearDot.hidden = !any;
  }

  function refreshAccountUi() {
    if (!ui) {
      return Promise.resolve(null);
    }
    return fetchMe().then(function (me) {
      meState = me;
      var bili = me && me.bili ? me.bili : null;
      if (bili) {
        ui.accountChip.textContent = 'B 站：' + (bili.uname || '已登录');
        ui.accountChip.title = '真实 B 站资料 · Lv.' + (bili.level || 0);
        ui.accountChip.classList.add('is-on');
        ui.loginBtn.hidden = true;
        ui.panelLoginLink.textContent = '切换 / 退出 B 站账号';
      } else {
        ui.accountChip.textContent = 'B 站未登录';
        ui.accountChip.title = '游客可直接游玩；登录后作品可读取真实 B 站资料';
        ui.accountChip.classList.remove('is-on');
        ui.loginBtn.hidden = false;
        ui.panelLoginLink.textContent = '登录 / 绑定 B 站';
      }
      loadFavoriteState();
      return me;
    });
  }

  function handleLoginSubmit(event) {
    event.preventDefault();
    if (!ui || ui.loginSubmit.disabled) {
      return;
    }
    var username = ui.loginUser.value.trim();
    var password = ui.loginPass.value;
    if (!username || !password) {
      setLoginStatus('请输入 B 站账号和密码', 'error');
      return;
    }
    if (!captchaVerified || !captchaInfo || !captchaInfo.validate || !captchaInfo.seccode) {
      setLoginStatus('请先完成 B 站验证码', 'error');
      return;
    }
    ui.loginSubmit.disabled = true;
    ui.loginSubmit.textContent = '正在登录…';
    setLoginStatus('正在向 B 站验证账号…', 'info');
    fetch(apiPath('api/bili/web/login'), {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        username: username,
        password: password,
        token: captchaInfo.token,
        challenge: captchaInfo.challenge,
        validate: captchaInfo.validate,
        seccode: captchaInfo.seccode
      })
    }).then(function (response) {
      return response.json().then(function (data) {
        if (!response.ok || !data || !data.ok) {
          throw new Error((data && data.error) || 'B 站登录失败');
        }
        return data;
      });
    }).then(function () {
      ui.loginPass.value = '';
      setLoginStatus('登录成功，正在重新载入作品…', 'success');
      setTimeout(function () {
        location.reload();
      }, 500);
    }).catch(function (error) {
      captchaVerified = false;
      setLoginStatus(error && error.message ? error.message : 'B 站登录失败', 'error');
      startCaptcha();
    }).then(function () {
      ui.loginSubmit.disabled = false;
      ui.loginSubmit.textContent = '登录 B 站';
    });
  }

  function toggleFromSettings(event) {
    var target = event.target;
    if (!(target instanceof Element)) {
      return;
    }
    var key = target.getAttribute('data-toggle');
    if (!key) {
      return;
    }
    var patch = {};
    patch[key] = !!target.checked;
    saveSettings(patch);
  }

  function buildUi() {
    if (ui || !document.body) {
      return;
    }
    var host = document.createElement('div');
    host.id = '__toyhub_web_host';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
    var shadow = host.attachShadow({ mode: 'open' });
    var toggleHtml = TOGGLES.map(function (item) {
      return '<label class="toggle"><span class="toggle__text"><b>' + item.name + '</b><small>' + item.desc + '</small></span><input type="checkbox" data-toggle="' + item.key + '"></label>';
    }).join('');
    shadow.innerHTML = [
      '<style>',
      ':host{all:initial}',
      '*{box-sizing:border-box}',
      '.bar{position:fixed;top:10px;right:12px;display:flex;gap:6px;align-items:center;pointer-events:auto;font:13px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#141210}',
      '.bar button,.bar a{border:1px solid rgba(20,18,16,.18);background:rgba(243,238,217,.94);color:#141210;border-radius:999px;padding:6px 11px;font:inherit;cursor:pointer;text-decoration:none;box-shadow:0 2px 10px rgba(0,0,0,.10);backdrop-filter:blur(8px)}',
      '.bar button:hover,.bar a:hover{background:#fffdf4}',
      '.bar .gear{position:relative;padding:6px 10px}',
      '.gear__dot{position:absolute;right:2px;top:1px;width:7px;height:7px;border-radius:50%;background:#c33b2f;border:1px solid #fff}',
      '.bar .account{max-width:min(46vw,260px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.bar .account.is-on{border-color:rgba(33,120,76,.35);background:rgba(229,242,228,.95)}',
      '.panel{position:fixed;top:52px;right:12px;width:min(330px,calc(100vw - 24px));max-height:calc(100vh - 68px);overflow:auto;pointer-events:auto;background:#f3eed9;color:#141210;border:1px solid rgba(20,18,16,.18);border-radius:14px;padding:14px;font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;box-shadow:0 18px 48px rgba(0,0,0,.24)}',
      '.panel__head{display:flex;justify-content:space-between;align-items:baseline;gap:10px;border-bottom:1px solid rgba(20,18,16,.14);padding-bottom:9px;margin-bottom:8px}',
      '.panel__head b{font-size:14px;letter-spacing:.02em}',
      '.panel__head span{font-size:11px;opacity:.6}',
      '.panel__links{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px}',
      '.panel__link{border:1px solid rgba(20,18,16,.22);background:rgba(255,253,244,.7);color:#141210;border-radius:8px;padding:7px 9px;font:12px/1.2 inherit;text-decoration:none;cursor:pointer}',
      '.panel__link:hover{background:#fffdf4}',
      '.toggle{display:flex;gap:10px;align-items:flex-start;justify-content:space-between;padding:8px 0;border-bottom:1px dashed rgba(20,18,16,.12);cursor:pointer}',
      '.toggle__text{display:flex;flex-direction:column;gap:2px}',
      '.toggle__text b{font-weight:650}',
      '.toggle__text small{opacity:.62;font-size:11px}',
      '.toggle input{margin-top:2px;accent-color:#141210}',
      '.panel__note{margin:10px 0 0;font-size:11px;line-height:1.55;opacity:.68}',
      '.panel__note--warn{color:#8a3a22;opacity:.95}',
      '.panel__actions{display:flex;gap:6px;flex-wrap:wrap;margin:10px 0 0}',
      '.panel__btn{border:1px solid rgba(20,18,16,.22);background:rgba(255,253,244,.7);color:#141210;border-radius:8px;padding:7px 9px;font:12px/1.2 inherit;cursor:pointer}',
      '.panel__btn:hover{background:#fffdf4}',
      '.panel__btn.is-on{border-color:rgba(33,120,76,.4);background:rgba(229,242,228,.9)}',
      '.login{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(20,18,16,.46);pointer-events:auto;padding:18px;font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#141210}',
      '.login[hidden]{display:none}',
      '.card{position:relative;width:min(430px,100%);max-height:calc(100vh - 36px);overflow:auto;background:#f3eed9;border:1px solid rgba(20,18,16,.2);border-radius:16px;padding:22px;box-shadow:0 24px 80px rgba(0,0,0,.32)}',
      '.close{position:absolute;right:12px;top:8px;border:0;background:transparent;font-size:24px;line-height:1;color:#141210;cursor:pointer}',
      '.eyebrow{margin:0 0 5px;font-size:10px;letter-spacing:.16em;text-transform:uppercase;opacity:.55}',
      'h2{margin:0 0 8px;font-family:Georgia,"Songti SC",serif;font-size:25px;font-weight:600}',
      '.lead{margin:0 0 14px;font-size:12px;line-height:1.6;opacity:.76}',
      'label.field{display:block;font-size:12px;margin:0 0 10px}',
      'label.field input{display:block;width:100%;margin-top:5px;border:1px solid rgba(20,18,16,.24);border-radius:9px;padding:10px 11px;font:14px/1.35 inherit;background:#fffdf4;color:#141210;outline:none}',
      'label.field input:focus{border-color:#141210;box-shadow:0 0 0 2px rgba(20,18,16,.08)}',
      '.captcha{min-height:44px;margin:4px 0 8px}',
      '.status{min-height:18px;margin:2px 0 10px;font-size:12px;opacity:.8}',
      '.status.error{color:#b33125;opacity:1}',
      '.status.success{color:#21784c;opacity:1}',
      '.actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
      '.actions button{border-radius:9px;padding:10px 14px;font:13px/1.2 inherit;cursor:pointer}',
      '.primary{background:#141210;color:#f7f2df;border:1px solid #141210}',
      '.primary:disabled{opacity:.55;cursor:default}',
      '.ghost{background:transparent;color:#141210;border:1px solid rgba(20,18,16,.24)}',
      '.note{margin:12px 0 0;font-size:11px;line-height:1.6;opacity:.62}',
      '.toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);pointer-events:none;background:rgba(20,18,16,.92);color:#f7f2df;border-radius:999px;padding:9px 14px;font-size:12px;box-shadow:0 10px 30px rgba(0,0,0,.25)}',
      '.toast[hidden]{display:none}',
      '@media(max-width:640px){.bar{top:calc(6px + env(safe-area-inset-top));right:calc(7px + env(safe-area-inset-right));gap:4px;font-size:12px}.bar button,.bar a{padding:5px 8px}.bar .back,.bar .account,.bar #loginBtn{display:none}.panel{top:calc(44px + env(safe-area-inset-top));right:calc(7px + env(safe-area-inset-right));max-height:calc(100vh - 60px - env(safe-area-inset-top) - env(safe-area-inset-bottom))}.card{padding:18px}.toast{bottom:calc(14px + env(safe-area-inset-bottom))}}',
      '</style>',
      '<div class="bar">',
      '<a class="back" id="backLink">← 广场</a>',
      '<button type="button" class="account" id="accountChip">B 站未登录</button>',
      '<button type="button" id="loginBtn">登录 / 绑定 B 站</button>',
      '<button type="button" class="gear" id="gearBtn" aria-label="打开支持判定开关">⚙<span class="gear__dot" id="gearDot"></span></button>',
      '</div>',
      '<div class="panel" id="settingsPanel" hidden>',
      '<div class="panel__head"><b>网页启动器</b><span>支持判定改写</span></div>',
      '<div class="panel__links">',
      '<a class="panel__link" id="panelLoginLink" href="#">登录 / 绑定 B 站</a>',
      '<a class="panel__link" id="panelBackLink" href="./">返回 Toy 广场</a>',
      '</div>',
      toggleHtml,
      '<div class="panel__actions">',
      '<button type="button" class="panel__btn" id="favBtn">收藏到 Toy Hub</button>',
      '<button type="button" class="panel__btn" id="cloudUpBtn">上传本机云存档</button>',
      '<button type="button" class="panel__btn" id="cloudDownBtn">恢复 Toy Hub 云存档</button>',
      '</div>',
      '<p class="panel__note">只改写本机前端读取到的关注 / 点赞 / 投币 / 收藏 / 充电判定，不修改 B 站服务器状态。没有关注、三连或充电也能正常使用。云存档与排行榜默认保存在本机浏览器；登录后可手动上传或恢复 Toy Hub 云存档。</p>',
      '<p class="panel__note panel__note--warn" id="compatNote" hidden>该作品在 B 站要求登录（或未提供版本化内页），网页启动器使用了公开入口（兼容模式）。</p>',
      '</div>',
      '<div class="login" id="loginModal" hidden>',
      '<div class="card">',
      '<button type="button" class="close" id="loginClose" aria-label="关闭">×</button>',
      '<p class="eyebrow">OPTIONAL BILIBILI LOGIN</p>',
      '<h2>登录 / 绑定 B 站账号</h2>',
      '<p class="lead">登录后，作品能读取真实的 B 站昵称、头像和等级。密码只用于这次向 B 站换取登录态，本服务不保存密码或 B 站 Cookie；不登录也能以游客继续游玩，支持判定改写照常生效。</p>',
      '<form id="loginForm">',
      '<label class="field">B 站账号（手机号 / 邮箱）<input id="loginUser" type="text" autocomplete="username" maxlength="255" autocapitalize="off" spellcheck="false"></label>',
      '<label class="field">B 站密码<input id="loginPass" type="password" autocomplete="current-password" maxlength="255"></label>',
      '<div class="captcha" id="captchaBox"></div>',
      '<div class="status" id="loginStatus"></div>',
      '<div class="actions"><button type="submit" class="primary" id="loginSubmit">登录 B 站</button><button type="button" class="ghost" id="loginGuest">游客继续</button></div>',
      '</form>',
      '<p class="note">登录会在当前浏览器保留 180 天；如果 B 站触发手机号或安全校验，网页端会提示暂时无法继续。请只在信任本服务时输入密码。</p>',
      '</div>',
      '</div>',
      '<div class="toast" id="toast" hidden></div>'
    ].join('');

    document.body.appendChild(host);
    ui = {
      host: host,
      shadow: shadow,
      backLink: shadow.getElementById('backLink'),
      accountChip: shadow.getElementById('accountChip'),
      loginBtn: shadow.getElementById('loginBtn'),
      gearBtn: shadow.getElementById('gearBtn'),
      gearDot: shadow.getElementById('gearDot'),
      settingsPanel: shadow.getElementById('settingsPanel'),
      loginModal: shadow.getElementById('loginModal'),
      loginClose: shadow.getElementById('loginClose'),
      loginForm: shadow.getElementById('loginForm'),
      loginUser: shadow.getElementById('loginUser'),
      loginPass: shadow.getElementById('loginPass'),
      captchaBox: shadow.getElementById('captchaBox'),
      loginStatus: shadow.getElementById('loginStatus'),
      loginSubmit: shadow.getElementById('loginSubmit'),
      loginGuest: shadow.getElementById('loginGuest'),
      toast: shadow.getElementById('toast'),
      favBtn: shadow.getElementById('favBtn'),
      cloudUpBtn: shadow.getElementById('cloudUpBtn'),
      cloudDownBtn: shadow.getElementById('cloudDownBtn'),
      compatNote: shadow.getElementById('compatNote'),
      panelLoginLink: shadow.getElementById('panelLoginLink'),
      panelBackLink: shadow.getElementById('panelBackLink')
    };

    ui.backLink.href = siteBase ? siteBase + '/' : '/';
    ui.backLink.target = '_top';
    ui.backLink.title = '返回 Toy 广场';
    ui.panelBackLink.href = siteBase ? siteBase + '/' : '/';
    ui.panelBackLink.target = '_top';
    ui.panelLoginLink.addEventListener('click', function (event) {
      event.preventDefault();
      openLogin();
    });
    ui.accountChip.addEventListener('click', function () {
      if (!meState || !meState.bili) {
        openLogin();
      }
    });
    ui.loginBtn.addEventListener('click', openLogin);
    ui.loginClose.addEventListener('click', closeLogin);
    ui.loginGuest.addEventListener('click', closeLogin);
    ui.loginForm.addEventListener('submit', handleLoginSubmit);
    ui.favBtn.addEventListener('click', toggleFavorite);
    ui.cloudUpBtn.addEventListener('click', uploadCloudToHub);
    ui.cloudDownBtn.addEventListener('click', downloadCloudFromHub);
    ui.gearBtn.addEventListener('click', function () {
      ui.settingsPanel.hidden = !ui.settingsPanel.hidden;
      if (!ui.settingsPanel.hidden) {
        syncSettingsUi();
      }
    });
    ui.settingsPanel.addEventListener('change', toggleFromSettings);
    ui.loginModal.addEventListener('click', function (event) {
      if (event.target === ui.loginModal) {
        closeLogin();
      }
    });
    document.addEventListener('click', function (event) {
      if (ui.settingsPanel.hidden) {
        return;
      }
      if (event.composedPath && event.composedPath().indexOf(host) >= 0) {
        return;
      }
      closeSettings();
    });
    syncSettingsUi();
    if (META.source === 'unversioned' && ui.compatNote) {
      ui.compatNote.hidden = false;
    }
    refreshAccountUi();
  }

  // ------------------------------------------------------------------ boot
  installFetchHook();
  if (/[?&]toyhub_selftest=1(?:&|$)/.test(location.search)) {
    setTimeout(function () {
      var result = { framed: window.self !== window.top, runtime: true };
      Promise.resolve().then(function () {
        return toy.getAuthorRelation();
      }).then(function (value) {
        result.relation = value;
        return toy.getVideoUserActions({ videos: [{ bvid: 'BV1GJ411x7h7', aid: 170001 }] });
      }).then(function (value) {
        result.actions = value;
        return toy.getChargeUnlock({ minPrice: 1 });
      }).then(function (value) {
        result.charge = value;
        return toy.isSupport('getAuthorRelation');
      }).then(function (value) {
        result.supportsRelation = value;
        return toy.getUserProfile();
      }).then(function (value) {
        result.profile = value;
      }).catch(function (error) {
        result.profileError = String(error && error.message ? error.message : error);
      }).then(function () {
        try {
          document.documentElement.setAttribute('data-toyhub-selftest', JSON.stringify(result));
        } catch (error) {
          /* ignore */
        }
      });
    }, 900);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', buildUi, false);
  } else {
    buildUi();
  }
  setInterval(deepTick, 700);
})();
