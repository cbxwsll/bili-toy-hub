(function () {
  'use strict';

  if (window.__BTL_INSTALLED__) {
    return;
  }
  window.__BTL_INSTALLED__ = true;

  var VERSION = '1.0.0';
  var SETTINGS_KEY = '__biliToyLauncher.settings.v1';
  var DEFAULTS = {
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
    { key: 'deep', name: '深度兜底', desc: '扫描作品自己缓存的解锁状态位' }
  ];
  var FULL_ABILITIES = [
    'navigate', 'getQrCode', 'getUserProfile', 'getUserProfile.level', 'getIdentityToken',
    'reportAction', 'getCloudStorage', 'setCloudStorage', 'removeCloudStorage',
    'getSharedStorage', 'setSharedStorage', 'removeSharedStorage', 'llmChat',
    'getAuthorProfile', 'getAuthorVideos', 'getAuthorVideoRange', 'getAuthorRelation',
    'getVideoUserActions', 'submitScore', 'getRankList', 'getRankInfo', 'getMyRank',
    'clearScore', 'requestCamera', 'requestMicrophone', 'stopMedia', 'checkInputSafety',
    'getChargeUnlock', 'canWatchBySeasonIds', 'openChargePanel', 'getAnnualReport',
    'getTribeeMembership'
  ];

  var isTop = window.top === window;
  var toyKey = computeToyKey();
  var ui = null;
  var panelOpen = false;
  var accountInfoLoaded = false;
  var pendingPermissions = new Map();
  var permissionCache = Object.create(null);
  var permissionQueue = [];
  var showingPermission = false;
  var modalResolver = null;
  var selfTestStarted = false;
  var pendingHostRpc = new Map();
  var hostRpcSeq = 0;
  var cloudRestoreArmed = false;
  var cloudRestoreTimer = null;

  /* ------------------------------------------------------------------ */
  /* settings                                                           */
  /* ------------------------------------------------------------------ */

  function computeToyKey() {
    try {
      var match = location.pathname.match(/\/toy\/([^\/]+)/i);
      if (match && match[1]) {
        return 'slug:' + match[1];
      }
      if (window.__TOY_META__ && window.__TOY_META__.toy_id) {
        return 'id:' + window.__TOY_META__.toy_id;
      }
      return 'url:' + location.host + location.pathname;
    } catch (error) {
      return 'unknown';
    }
  }

  function readAllSettings() {
    try {
      var raw = localStorage.getItem(SETTINGS_KEY);
      var parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
      return {};
    }
  }

  function getSettings() {
    var all = readAllSettings();
    var value = Object.assign({}, DEFAULTS, all[toyKey] || {});
    value.deep = value.deep !== false;
    return value;
  }

  function saveSettings(patch) {
    try {
      var all = readAllSettings();
      var current = all[toyKey] && typeof all[toyKey] === 'object' ? all[toyKey] : {};
      all[toyKey] = Object.assign({}, current, patch);
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(all));
    } catch (error) {
      /* localStorage may be unavailable in some sandbox modes. */
    }
    syncToggles();
  }

  /* ------------------------------------------------------------------ */
  /* host messaging                                                     */
  /* ------------------------------------------------------------------ */

  function notifyHost(message) {
    try {
      if (isTop) {
        if (window.chrome && window.chrome.webview) {
          window.chrome.webview.postMessage(message);
        }
      } else {
        window.top.postMessage(Object.assign({ __btl: true }, message), '*');
      }
    } catch (error) {
      /* Host bridge is optional. */
    }
  }

  function broadcastToChildren(message) {
    try {
      var frames = window.frames;
      var payload = Object.assign({ __btl: true }, message);
      for (var i = 0; i < frames.length; i++) {
        try {
          frames[i].postMessage(payload, '*');
        } catch (error) {
          /* ignore */
        }
      }
    } catch (error) {
      /* ignore */
    }
  }

  function handleHubRpcResult(data) {
    var pending = pendingHostRpc.get(data.id);
    if (!pending) {
      return false;
    }
    pendingHostRpc.delete(data.id);
    if (data.ok) {
      pending.resolve(data.data);
    } else {
      pending.reject(new Error(data.error || 'Toy Hub 请求失败'));
    }
    return true;
  }

  function hostRpc(action, payload) {
    return new Promise(function (resolve, reject) {
      var id = 'rpc-' + (++hostRpcSeq);
      pendingHostRpc.set(id, { resolve: resolve, reject: reject });

      var message = {
        type: 'hubRpc',
        id: id,
        action: action,
        payload: payload || {}
      };

      try {
        if (isTop) {
          if (window.chrome && window.chrome.webview) {
            window.chrome.webview.postMessage(message);
          } else {
            throw new Error('Host bridge unavailable');
          }
        } else {
          window.top.postMessage(Object.assign({ __btl: true }, message), '*');
        }
      } catch (error) {
        pendingHostRpc.delete(id);
        reject(error);
        return;
      }

      setTimeout(function () {
        if (pendingHostRpc.has(id)) {
          pendingHostRpc.delete(id);
          reject(new Error('Toy Hub 请求超时'));
        }
      }, 30000);
    });
  }

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || typeof data !== 'object' || data.__btl !== true) {
      return;
    }

    if (data.type === 'toyStatus' || data.type === 'selftest') {
      if (isTop) {
        notifyHost(data);
      } else {
        try {
          window.top.postMessage(data, '*');
        } catch (error) {
          /* ignore */
        }
      }
      return;
    }

    if (data.type === 'hubRpc') {
      if (isTop) {
        notifyHost(data);
      } else {
        try {
          window.top.postMessage(data, '*');
        } catch (error) {
          /* ignore */
        }
      }
      return;
    }

    if (data.type === 'hubRpcResult') {
      handleHubRpcResult(data);
      if (!isTop) {
        broadcastToChildren(data);
      }
      return;
    }

    if (data.type === 'accountPermissionResponse') {
      var resolver = pendingPermissions.get(data.id);
      if (resolver) {
        pendingPermissions.delete(data.id);
        var allow = data.allow === true;
        if (data.kind) {
          permissionCache[data.kind] = allow;
        }
        resolver(allow);
      }
      return;
    }

    if (isTop && data.type === 'accountPermissionRequest') {
      permissionQueue.push({
        id: data.id,
        kind: data.kind === 'identity' ? 'identity' : 'profile',
        title: typeof data.title === 'string' ? data.title : '',
        toyKey: typeof data.toyKey === 'string' ? data.toyKey : '',
        source: event.source
      });
      processPermissionQueue();
    }
  }, false);

  if (isTop && window.chrome && window.chrome.webview) {
    window.chrome.webview.addEventListener('message', function (event) {
      var data = event.data;
      if (!data || typeof data !== 'object' || data.type !== 'hubRpcResult') {
        return;
      }
      handleHubRpcResult(data);
      broadcastToChildren(data);
    });
  }

  var lastStatusSignature = '';

  function postStatus(force) {
    if (!window.toy) {
      return;
    }

    var toy = {
      key: toyKey,
      host: location.host,
      path: location.pathname,
      hooked: true,
      patched: !!(window.toy && window.toy.__btlHooked),
      ui: !!ui,
      settings: getSettings(),
      version: VERSION
    };
    var signature = JSON.stringify(toy);
    if (!force && signature === lastStatusSignature) {
      return;
    }
    lastStatusSignature = signature;
    notifyHost({ type: 'toyStatus', toy: toy });
  }

  /* ------------------------------------------------------------------ */
  /* account permission dialog                                          */
  /* ------------------------------------------------------------------ */

  function permissionDeniedError(kind) {
    var error = new Error('account_permission_denied:' + kind);
    error.name = 'NotAllowedError';
    return error;
  }

  function requestAccountPermission(kind) {
    if (permissionCache[kind] !== undefined) {
      return Promise.resolve(permissionCache[kind]);
    }

    return new Promise(function (resolve) {
      var id = 'perm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      pendingPermissions.set(id, resolve);

      try {
        window.top.postMessage({
          __btl: true,
          type: 'accountPermissionRequest',
          id: id,
          kind: kind,
          title: (document.title || '').trim(),
          toyKey: toyKey
        }, '*');
      } catch (error) {
        pendingPermissions.delete(id);
        resolve(false);
        return;
      }

      setTimeout(function () {
        if (pendingPermissions.has(id)) {
          pendingPermissions.delete(id);
          resolve(false);
        }
      }, 120000);
    });
  }

  function processPermissionQueue() {
    if (showingPermission || permissionQueue.length === 0) {
      return;
    }

    showingPermission = true;
    var request = permissionQueue.shift();

    showPermissionModal(request).then(function (allow) {
      try {
        if (request.source && typeof request.source.postMessage === 'function') {
          request.source.postMessage({
            __btl: true,
            type: 'accountPermissionResponse',
            id: request.id,
            kind: request.kind,
            allow: allow === true
          }, '*');
        }
      } catch (error) {
        /* The requesting frame may have navigated away. */
      }
    }).catch(function () {
      /* ignore */
    }).then(function () {
      showingPermission = false;
      processPermissionQueue();
    });
  }

  function showPermissionModal(request) {
    return new Promise(function (resolve) {
      if (!ensureUiMounted() || !ui) {
        resolve(false);
        return;
      }
      if (modalResolver) {
        resolve(false);
        return;
      }

      modalResolver = resolve;
      var isIdentity = request.kind === 'identity';
      ui.modalTitle.textContent = isIdentity
        ? '允许 Toy 获取身份令牌？'
        : '允许 Toy 读取账号资料？';
      ui.modalDesc.textContent = isIdentity
        ? '此 Toy 申请获取你的 B 站身份令牌，可能用于登录或身份校验。'
        : '此 Toy 申请获取你的 B 站昵称、头像、等级等账号资料，用于展示或存档。';

      var label = (request.title || '').trim();
      if (label.length > 80) {
        label = label.slice(0, 80) + '…';
      }
      ui.modalToy.textContent = label ? '作品：' + label : (request.toyKey ? '作品：' + request.toyKey : '');
      ui.modalNote.textContent = '账号资料始终来自 B 站真实数据，不会被“关注 / 三连”开关伪造。允许仅在本次页面会话内有效。';
      ui.modal.hidden = false;
      try {
        ui.deny.focus();
      } catch (error) {
        /* focus can fail if the iframe is not focused */
      }
    });
  }

  function finishPermission(allow) {
    if (!modalResolver) {
      return;
    }
    var resolve = modalResolver;
    modalResolver = null;
    if (ui) {
      ui.modal.hidden = true;
    }
    resolve(allow === true);
  }

  /* ------------------------------------------------------------------ */
  /* shadow-DOM UI (gear + panel + permission modal)                    */
  /* ------------------------------------------------------------------ */

  var UI_HTML = `
<style>
  *, *::before, *::after { box-sizing: border-box; }
  [hidden] { display: none !important; }
  button { font-family: inherit; cursor: pointer; }
  .gear {
    position: fixed; top: 10px; right: 10px; z-index: 30;
    width: 42px; height: 42px; padding: 0;
    display: inline-flex; align-items: center; justify-content: center;
    border: 1px solid rgba(123,196,222,.22); border-radius: 50%;
    background: rgba(4,10,17,.9); color: #fff;
    box-shadow: 0 8px 24px rgba(0,0,0,.42);
    backdrop-filter: blur(12px);
    pointer-events: auto; transition: background .16s ease, color .16s ease, transform .16s ease;
  }
  .gear:hover { background: rgba(91,225,255,.95); color: #03111b; border-color: transparent; transform: scale(1.04); }
  .gear .dot {
    position: absolute; right: 5px; top: 5px; width: 8px; height: 8px;
    border-radius: 50%; background: #5de3b5;
    box-shadow: 0 0 0 2px rgba(4,10,17,.92); display: none;
  }
  .gear .dot.on { display: block; }
  .panel {
    position: fixed; top: 60px; right: 10px; z-index: 29;
    width: 340px; max-width: calc(100vw - 20px); max-height: calc(100vh - 80px);
    overflow: auto; padding: 16px;
    border: 1px solid rgba(123,196,222,.18); border-radius: 18px;
    background: rgba(6,18,28,.97); color: #ebf6f9;
    box-shadow: 0 24px 60px rgba(0,0,0,.52);
    backdrop-filter: blur(20px);
    font-family: "Microsoft YaHei UI", "Microsoft YaHei", system-ui, -apple-system, "Segoe UI", sans-serif;
    font-size: 13px; line-height: 1.45;
    pointer-events: auto;
  }
  .panel-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; margin-bottom: 12px; }
  .panel-title { font-family: "Bahnschrift", "Microsoft YaHei UI", sans-serif; font-size: 15px; font-weight: 700; letter-spacing: .2px; }
  .panel-sub { margin-top: 3px; color: #91aab6; font-size: 11px; word-break: break-all; }
  .icon-btn {
    width: 28px; height: 28px; flex: none; padding: 0; border: 0; border-radius: 50%;
    background: rgba(123,196,222,.09); color: #91aab6; font-size: 18px; line-height: 1;
  }
  .icon-btn:hover { background: rgba(255,255,255,.14); color: #fff; }
  .account-card {
    display: flex; align-items: center; gap: 10px;
    padding: 10px; margin-bottom: 12px;
    border: 1px solid rgba(123,196,222,.09); border-radius: 12px;
    background: rgba(123,196,222,.035);
  }
  .avatar {
    width: 36px; height: 36px; flex: none; border-radius: 50%;
    display: grid; place-items: center; overflow: hidden;
    background: linear-gradient(135deg, #102d3d, #081925);
    color: #91aab6; font-size: 13px; font-weight: 700;
  }
  .avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .account-info { min-width: 0; }
  .account-name { font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .account-sub { margin-top: 2px; color: #91aab6; font-size: 11px; }
  .rows { margin: 2px 0 10px; }
  .row {
    display: flex; align-items: center; gap: 12px;
    padding: 10px 0; border-bottom: 1px solid rgba(123,196,222,.09);
  }
  .row:last-child { border-bottom: 0; }
  .row-text { flex: 1; min-width: 0; }
  .row-name { font-size: 12.5px; font-weight: 600; color: #ebf6f9; }
  .row-desc { margin-top: 2px; color: #91aab6; font-size: 11px; line-height: 1.4; }
  .switch { position: relative; display: inline-flex; width: 40px; height: 22px; flex: none; }
  .switch input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; z-index: 2; }
  .slider {
    position: absolute; inset: 0; border-radius: 999px; background: #163447;
    transition: background .18s ease;
  }
  .slider::after {
    content: ''; position: absolute; top: 3px; left: 3px; width: 16px; height: 16px;
    border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,.4);
    transition: transform .18s ease;
  }
  .switch input:checked + .slider { background: linear-gradient(135deg, #5be1ff, #4d8dff); }
  .switch input:checked + .slider::after { transform: translateX(18px); }
  .panel-actions { display: flex; gap: 7px; margin: 10px 0 12px; }
  .cloud-box {
    margin: 12px 0 2px; padding: 11px 12px;
    border: 1px solid rgba(123,196,222,.12); border-radius: 11px;
    background: rgba(123,196,222,.035);
  }
  .cloud-title {
    display: flex; align-items: center; justify-content: space-between;
    margin-bottom: 5px; color: #c6d9e1; font-size: 12px; font-weight: 650;
  }
  .cloud-title span:last-child {
    color: #65808d; font-family: "Cascadia Mono", "Consolas", monospace;
    font-size: 8.5px; letter-spacing: .8px;
  }
  .cloud-desc { min-height: 16px; color: #91aab6; font-size: 10.5px; line-height: 1.55; }
  .cloud-actions { display: flex; gap: 7px; margin-top: 8px; }
  .cloud-actions .mini { height: 30px; }
  .mini {
    flex: 1; height: 32px; padding: 0 8px;
    border: 1px solid rgba(123,196,222,.15); border-radius: 9px;
    background: rgba(123,196,222,.05); color: #c6d9e1;
    font-size: 11.5px; white-space: nowrap;
  }
  .mini:hover { background: rgba(123,196,222,.12); }
  .mini:disabled { opacity: .5; cursor: default; }
  .mini.primary { border: 0; background: linear-gradient(135deg, #5be1ff, #4d8dff); color: #03111b; font-weight: 700; }
  .panel-note {
    padding-top: 10px; border-top: 1px solid rgba(123,196,222,.09);
    color: #65808d; font-size: 10.5px; line-height: 1.65;
  }
  .modal {
    position: fixed; inset: 0; z-index: 60;
    display: flex; align-items: center; justify-content: center;
    padding: 18px; background: rgba(2,6,10,.72);
    backdrop-filter: blur(7px);
    pointer-events: auto;
    font-family: "Microsoft YaHei UI", "Microsoft YaHei", system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  .modal-card {
    width: 420px; max-width: 100%; padding: 22px;
    border: 1px solid rgba(123,196,222,.2); border-radius: 18px;
    background: #081825; color: #ebf6f9;
    box-shadow: 0 30px 80px rgba(0,0,0,.62);
  }
  .modal-kicker { color: #5be1ff; font-size: 11px; font-weight: 700; letter-spacing: .8px; }
  .modal-title { margin-top: 8px; font-size: 18px; font-weight: 750; }
  .modal-desc { margin-top: 10px; color: #c6d9e1; font-size: 13px; line-height: 1.7; }
  .modal-toy { margin-top: 10px; padding: 8px 10px; border-radius: 9px; background: rgba(123,196,222,.05); color: #c6d9e1; font-size: 11.5px; word-break: break-all; }
  .modal-note { margin-top: 12px; color: #65808d; font-size: 11px; line-height: 1.6; }
  .modal-actions { display: grid; grid-template-columns: 1fr 1.25fr; gap: 10px; margin-top: 18px; }
  .mbtn { height: 40px; border-radius: 11px; font-size: 13px; font-weight: 650; }
  .mbtn.deny { border: 1px solid rgba(123,196,222,.2); background: rgba(123,196,222,.05); color: #c6d9e1; }
  .mbtn.deny:hover { background: rgba(123,196,222,.15); }
  .mbtn.allow { border: 0; background: linear-gradient(135deg, #5be1ff, #4d8dff); color: #03111b; }
  .mbtn.allow:hover { filter: brightness(1.06); }

  /* ---- skylin.xin homepage editorial theme ---- */
  .gear {
    border: 1px solid #141210; border-radius: 50%;
    background: #faf5e4; color: #141210;
    box-shadow: 2px 2px 0 rgba(20,18,16,.22);
    backdrop-filter: none;
  }
  .gear:hover { background: #141210; color: #f3eed9; border-color: #141210; transform: translate(-1px,-1px); }
  .gear .dot { background: #b3261e; box-shadow: 0 0 0 2px #faf5e4; }
  .panel {
    border: 1px solid #141210; border-radius: 2px;
    background: #faf5e4; color: #141210;
    box-shadow: 8px 8px 0 rgba(20,18,16,.18);
    backdrop-filter: none;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  .panel-head { border-bottom: 1px solid rgba(20,18,16,.28); padding-bottom: 10px; }
  .panel-title { font-family: Georgia, "Times New Roman", "Noto Serif SC", "Songti SC", "STSong", serif; font-size: 19px; letter-spacing: -.01em; }
  .panel-sub { color: rgba(20,18,16,.55); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 10px; letter-spacing: .04em; }
  .icon-btn { border: 1px solid rgba(20,18,16,.28); border-radius: 50%; background: transparent; color: rgba(20,18,16,.55); }
  .icon-btn:hover { background: #141210; color: #f3eed9; }
  .account-card { border: 1px solid rgba(20,18,16,.22); border-radius: 2px; background: #f3eed9; }
  .avatar { border: 1px solid rgba(20,18,16,.35); background: #f3eed9; color: #141210; font-family: Georgia, "Times New Roman", serif; }
  .account-name { color: #141210; }
  .account-sub { color: rgba(20,18,16,.55); }
  .row { border-bottom: 1px solid rgba(20,18,16,.16); }
  .row-name { color: #141210; }
  .row-desc { color: rgba(20,18,16,.55); }
  .slider { background: rgba(20,18,16,.22); }
  .slider::after { background: #faf5e4; box-shadow: 0 1px 2px rgba(0,0,0,.25); }
  .switch input:checked + .slider { background: #141210; }
  .mini { border: 1px solid rgba(20,18,16,.45); border-radius: 999px; background: transparent; color: #141210; letter-spacing: .08em; }
  .mini:hover { background: #141210; color: #f3eed9; }
  .mini.primary { border: 1px solid #141210; border-radius: 999px; background: #141210; color: #f3eed9; }
  .mini.primary:hover { background: #141210; color: #f3eed9; box-shadow: 3px 3px 0 rgba(20,18,16,.35); transform: translate(-1px,-1px); }
  .cloud-box { border: 1px solid rgba(20,18,16,.22); border-radius: 2px; background: #f3eed9; }
  .cloud-title { color: #141210; }
  .cloud-title span:last-child { color: rgba(20,18,16,.55); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Courier New", monospace; }
  .cloud-desc { color: rgba(20,18,16,.55); }
  .panel-note { border-top: 1px solid rgba(20,18,16,.18); color: rgba(20,18,16,.55); }
  .modal { background: rgba(20,18,16,.55); backdrop-filter: blur(6px); }
  .modal-card { border: 1px solid #141210; border-radius: 2px; background: #faf5e4; color: #141210; box-shadow: 10px 10px 0 rgba(20,18,16,.2); }
  .modal-kicker { color: #b3261e; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; letter-spacing: .16em; }
  .modal-title { font-family: Georgia, "Times New Roman", "Noto Serif SC", "Songti SC", "STSong", serif; font-size: 22px; letter-spacing: -.01em; }
  .modal-desc { color: rgba(20,18,16,.7); }
  .modal-toy { border: 1px solid rgba(20,18,16,.18); border-radius: 2px; background: #f3eed9; color: #141210; }
  .modal-note { color: rgba(20,18,16,.55); }
  .mbtn { border-radius: 999px; letter-spacing: .08em; }
  .mbtn.deny { border: 1px solid rgba(20,18,16,.45); background: transparent; color: #141210; }
  .mbtn.deny:hover { background: #141210; color: #f3eed9; }
  .mbtn.allow { border: 1px solid #141210; background: #141210; color: #f3eed9; }
  .mbtn.allow:hover { filter: none; box-shadow: 3px 3px 0 rgba(20,18,16,.35); transform: translate(-1px,-1px); }
</style>
<button class="gear" id="btl-gear" title="Toy 判定设置" aria-label="Toy 判定设置">
  <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="3"></circle>
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
  </svg>
  <span class="dot" id="btl-dot"></span>
</button>
<div class="panel" id="btl-panel" hidden>
  <div class="panel-head">
    <div>
      <div class="panel-title">Toy 判定</div>
      <div class="panel-sub" id="btl-panel-sub"></div>
    </div>
    <button class="icon-btn" id="btl-close" title="关闭">×</button>
  </div>
  <div class="account-card">
    <div class="avatar" id="btl-avatar">?</div>
    <div class="account-info">
      <div class="account-name" id="btl-account-name">读取真实账号…</div>
      <div class="account-sub" id="btl-account-sub">B 站真实账号资料</div>
    </div>
  </div>
  <div class="rows" id="btl-rows"></div>
  <div class="cloud-box">
    <div class="cloud-title"><span>Toy 云存档</span><span>OPTIONAL</span></div>
    <div class="cloud-desc" id="btl-cloud-status">Toy 官方云存档由 B 站 / 作者提供，与本项目无关；这里只做可选备份。</div>
    <div class="cloud-actions">
      <button class="mini" id="btl-cloud-save" type="button">备份云存档</button>
      <button class="mini" id="btl-cloud-load" type="button">恢复云存档</button>
    </div>
  </div>
  <div class="panel-actions">
    <button class="mini primary" id="btl-all-on">全部开启</button>
    <button class="mini" id="btl-all-off">全部关闭</button>
    <button class="mini" id="btl-reload">刷新本作</button>
  </div>
  <div class="panel-note">
    只改写关注 / 点赞 / 投币 / 收藏 / 充电等“支持判定”。账号资料始终读取 B 站真实数据，Toy 申请时会单独弹窗确认。Toy 自身的官方云存档与本项目无关。
  </div>
</div>
<div class="modal" id="btl-modal" hidden>
  <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="btl-modal-title">
    <div class="modal-kicker">ACCOUNT PERMISSION</div>
    <div class="modal-title" id="btl-modal-title">允许 Toy 读取账号资料？</div>
    <div class="modal-desc" id="btl-modal-desc"></div>
    <div class="modal-toy" id="btl-modal-toy"></div>
    <div class="modal-note" id="btl-modal-note"></div>
    <div class="modal-actions">
      <button class="mbtn deny" id="btl-deny">拒绝</button>
      <button class="mbtn allow" id="btl-allow">允许</button>
    </div>
  </div>
</div>`;

  function ensureUiMounted() {
    if (ui) {
      return ui;
    }
    if (!document.documentElement) {
      return null;
    }

    var host = document.createElement('div');
    host.id = '__btl_host';
    host.style.cssText = 'all: initial; position: fixed; top: 0; left: 0; width: 0; height: 0; z-index: 2147483647; pointer-events: none;';

    var shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = UI_HTML;

    document.documentElement.appendChild(host);

    var gear = shadow.getElementById('btl-gear');
    var panel = shadow.getElementById('btl-panel');
    var panelSub = shadow.getElementById('btl-panel-sub');
    var rows = shadow.getElementById('btl-rows');
    var dot = shadow.getElementById('btl-dot');
    var avatar = shadow.getElementById('btl-avatar');
    var accountName = shadow.getElementById('btl-account-name');
    var accountSub = shadow.getElementById('btl-account-sub');
    var modal = shadow.getElementById('btl-modal');
    var modalTitle = shadow.getElementById('btl-modal-title');
    var modalDesc = shadow.getElementById('btl-modal-desc');
    var modalToy = shadow.getElementById('btl-modal-toy');
    var modalNote = shadow.getElementById('btl-modal-note');
    var deny = shadow.getElementById('btl-deny');
    var allow = shadow.getElementById('btl-allow');
    var cloudStatus = shadow.getElementById('btl-cloud-status');
    var cloudSave = shadow.getElementById('btl-cloud-save');
    var cloudLoad = shadow.getElementById('btl-cloud-load');

    ui = {
      host: host,
      shadow: shadow,
      gear: gear,
      panel: panel,
      panelSub: panelSub,
      rows: rows,
      dot: dot,
      avatar: avatar,
      accountName: accountName,
      accountSub: accountSub,
      modal: modal,
      modalTitle: modalTitle,
      modalDesc: modalDesc,
      modalToy: modalToy,
      modalNote: modalNote,
      deny: deny,
      allow: allow,
      cloudStatus: cloudStatus,
      cloudSave: cloudSave,
      cloudLoad: cloudLoad
    };

    TOGGLES.forEach(function (item) {
      var row = document.createElement('div');
      row.className = 'row';

      var text = document.createElement('div');
      text.className = 'row-text';

      var name = document.createElement('div');
      name.className = 'row-name';
      name.textContent = item.name;

      var desc = document.createElement('div');
      desc.className = 'row-desc';
      desc.textContent = item.desc;

      text.appendChild(name);
      text.appendChild(desc);

      var label = document.createElement('label');
      label.className = 'switch';

      var input = document.createElement('input');
      input.type = 'checkbox';
      input.setAttribute('data-key', item.key);
      input.addEventListener('change', function () {
        var patch = {};
        patch[item.key] = input.checked;
        saveSettings(patch);
        updateGearDot();
        postStatus();
      });

      var slider = document.createElement('span');
      slider.className = 'slider';

      label.appendChild(input);
      label.appendChild(slider);

      row.appendChild(text);
      row.appendChild(label);
      rows.appendChild(row);
    });

    gear.style.display = window.toy ? 'inline-flex' : 'none';

    gear.addEventListener('click', function (event) {
      event.stopPropagation();
      panelOpen = !panelOpen;
      panel.hidden = !panelOpen;
      if (panelOpen) {
        refreshAccountInfo();
      }
    });

    shadow.getElementById('btl-close').addEventListener('click', function (event) {
      event.stopPropagation();
      panelOpen = false;
      panel.hidden = true;
    });

    shadow.getElementById('btl-all-on').addEventListener('click', function () {
      setAllToggles(true);
    });

    shadow.getElementById('btl-all-off').addEventListener('click', function () {
      setAllToggles(false);
    });

    shadow.getElementById('btl-reload').addEventListener('click', function () {
      try {
        location.reload();
      } catch (error) {
        /* ignore */
      }
    });

    cloudSave.addEventListener('click', function (event) {
      event.stopPropagation();
      backupToyCloud();
    });

    cloudLoad.addEventListener('click', function (event) {
      event.stopPropagation();
      restoreToyCloud();
    });

    deny.addEventListener('click', function (event) {
      event.stopPropagation();
      finishPermission(false);
    });

    allow.addEventListener('click', function (event) {
      event.stopPropagation();
      finishPermission(true);
    });

    modal.addEventListener('click', function (event) {
      if (event.target === modal) {
        finishPermission(false);
      }
    });

    modal.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        finishPermission(false);
      }
    });

    var stopEvents = [
      'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu',
      'pointerdown', 'pointerup', 'pointermove',
      'touchstart', 'touchend', 'touchmove',
      'wheel', 'keydown', 'keyup'
    ];
    stopEvents.forEach(function (name) {
      host.addEventListener(name, function (event) {
        event.stopPropagation();
      }, false);
    });

    syncToggles();
    return ui;
  }

  function syncToggles() {
    if (!ui) {
      return;
    }
    var settings = getSettings();
    TOGGLES.forEach(function (item) {
      var input = ui.shadow.querySelector('input[data-key="' + item.key + '"]');
      if (input) {
        input.checked = settings[item.key] !== false;
      }
    });
    ui.dot.classList.toggle('on', !!(settings.follow || settings.like || settings.coin || settings.fav || settings.charge || settings.authorVideos || settings.deep));
    ui.panelSub.textContent = toyKey;
  }

  function setAllToggles(value) {
    var patch = {};
    TOGGLES.forEach(function (item) {
      patch[item.key] = value;
    });
    saveSettings(patch);
    updateGearDot();
    postStatus();
  }

  function updateGearDot() {
    if (!ui) {
      return;
    }
    var settings = getSettings();
    ui.dot.classList.toggle('on', !!(settings.follow || settings.like || settings.coin || settings.fav || settings.charge || settings.authorVideos || settings.deep));
  }

  function updateUiForToy() {
    if (!ui) {
      return;
    }
    ui.gear.style.display = window.toy ? 'inline-flex' : 'none';
    ui.panelSub.textContent = toyKey;
    syncToggles();
  }

  function setAvatar(url) {
    if (!ui) {
      return;
    }
    while (ui.avatar.firstChild) {
      ui.avatar.removeChild(ui.avatar.firstChild);
    }
    if (url) {
      var image = document.createElement('img');
      image.src = url;
      image.alt = '';
      image.referrerPolicy = 'no-referrer';
      image.addEventListener('error', function () {
        ui.avatar.textContent = '?';
      });
      ui.avatar.appendChild(image);
    } else {
      ui.avatar.textContent = '?';
    }
  }

  function refreshAccountInfo() {
    if (!ui) {
      return;
    }

    var toy = window.toy;
    var original = toy && toy.__btlOrig;
    if (!original || typeof original.getUserProfile !== 'function') {
      ui.accountName.textContent = '无法读取账号';
      ui.accountSub.textContent = '作品未提供账号接口';
      setAvatar('');
      return;
    }

    if (accountInfoLoaded) {
      return;
    }
    accountInfoLoaded = true;

    ui.accountName.textContent = '读取真实账号…';
    ui.accountSub.textContent = 'B 站真实账号资料';

    Promise.resolve().then(function () {
      return original.getUserProfile();
    }).then(function (profile) {
      if (!profile || typeof profile !== 'object') {
        ui.accountName.textContent = '未登录';
        ui.accountSub.textContent = 'Toy 读取时会失败，不会伪造账号';
        setAvatar('');
        return;
      }
      var name = profile.nickname || profile.uname || profile.name || 'B 站用户';
      var avatar = profile.avatar || profile.face || '';
      ui.accountName.textContent = name;
      ui.accountSub.textContent = '真实账号' + (profile.level ? ' · Lv.' + profile.level : '');
      setAvatar(avatar);
    }).catch(function () {
      ui.accountName.textContent = '未登录';
      ui.accountSub.textContent = 'Toy 读取时会失败，不会伪造账号';
      setAvatar('');
    });
  }

  function setCloudStatus(text) {
    if (ui) {
      ui.cloudStatus.textContent = text;
    }
  }

  function resetCloudRestoreButton() {
    cloudRestoreArmed = false;
    if (cloudRestoreTimer) {
      clearTimeout(cloudRestoreTimer);
      cloudRestoreTimer = null;
    }
    if (ui) {
      ui.cloudLoad.textContent = '恢复云存档';
    }
  }

  function cloudOriginal(method) {
    var toy = window.toy;
    var original = toy && toy.__btlOrig;
    if (!original || typeof original[method] !== 'function') {
      return null;
    }
    return original[method];
  }

  async function backupToyCloud() {
    var getCloud = cloudOriginal('getCloudStorage');
    if (!getCloud) {
      setCloudStatus('此作品未提供官方云存档接口');
      return;
    }
    if (ui) {
      ui.cloudSave.disabled = true;
      ui.cloudLoad.disabled = true;
    }
    setCloudStatus('读取作品云存档…');
    try {
      var data = await getCloud();
      if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length === 0) {
        setCloudStatus('作品云存档为空，先玩一会再备份');
        return;
      }
      setCloudStatus('上传到 Toy Hub…');
      var item = await hostRpc('cloudSave', {
        toyId: toyKey,
        title: (document.title || toyKey).slice(0, 120),
        data: data
      });
      var when = item && item.updated_at ? ' · ' + String(item.updated_at) : '';
      setCloudStatus('已备份到 Toy Hub' + when);
    } catch (error) {
      setCloudStatus('备份失败：' + (error && error.message ? error.message : error));
    } finally {
      if (ui) {
        ui.cloudSave.disabled = false;
        ui.cloudLoad.disabled = false;
      }
    }
  }

  async function restoreToyCloud() {
    if (!cloudRestoreArmed) {
      cloudRestoreArmed = true;
      if (ui) {
        ui.cloudLoad.textContent = '再次点击确认恢复';
      }
      setCloudStatus('恢复会覆盖作品当前的 Toy 云存档，再次点击确认');
      cloudRestoreTimer = setTimeout(resetCloudRestoreButton, 5000);
      return;
    }

    resetCloudRestoreButton();
    var setCloud = cloudOriginal('setCloudStorage');
    if (!setCloud) {
      setCloudStatus('此作品未提供官方云存档接口');
      return;
    }
    if (ui) {
      ui.cloudSave.disabled = true;
      ui.cloudLoad.disabled = true;
    }
    setCloudStatus('读取 Toy Hub 云存档…');
    try {
      var item = await hostRpc('cloudLoad', { toyId: toyKey });
      var data = item && item.data;
      if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length === 0) {
        setCloudStatus('Toy Hub 上没有此作品的云存档');
        return;
      }
      setCloudStatus('写入作品云存档…');
      await setCloud(data);
      setCloudStatus('已恢复，正在刷新作品…');
      setTimeout(function () {
        try {
          location.reload();
        } catch (error) {
          /* ignore */
        }
      }, 600);
    } catch (error) {
      setCloudStatus('恢复失败：' + (error && error.message ? error.message : error));
    } finally {
      if (ui) {
        ui.cloudSave.disabled = false;
        ui.cloudLoad.disabled = false;
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* toy SDK hooks                                                      */
  /* ------------------------------------------------------------------ */

  function safeCall(fn, args) {
    if (typeof fn !== 'function') {
      return Promise.resolve({ ok: false, error: new Error('unsupported') });
    }
    try {
      return Promise.resolve(fn.apply(null, args)).then(
        function (value) { return { ok: true, value: value }; },
        function (error) { return { ok: false, error: error }; }
      );
    } catch (error) {
      return Promise.resolve({ ok: false, error: error });
    }
  }

  function followFields(value) {
    return {
      isFollowing: !!value,
      isFollow: !!value,
      follow: !!value,
      isFollowed: !!value,
      followed: !!value,
      attribute: value ? 2 : 0
    };
  }

  function chargeFields(value) {
    return {
      isCharging: !!value,
      charged: !!value,
      paid: !!value,
      privilege_type: value ? 1 : 0,
      privilegeType: value ? 1 : 0,
      remain_days: value ? 30 : 0,
      remainDays: value ? 30 : 0
    };
  }

  function cloneObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return {};
    }
    var result = {};
    Object.keys(value).forEach(function (key) {
      result[key] = value[key];
    });
    return result;
  }

  function buildRelation(raw, settings) {
    var base = {};
    if (raw && typeof raw === 'object') {
      if (raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)) {
        base = cloneObject(raw.data);
      } else {
        base = cloneObject(raw);
      }
    }

    if (settings.follow) {
      Object.assign(base, followFields(true));
    } else if (raw && base.isFollowing === undefined && base.attribute !== undefined) {
      var inferred = base.attribute === 2;
      Object.assign(base, followFields(inferred));
    }

    if (settings.charge) {
      Object.assign(base, chargeFields(true));
    } else if (raw && base.isCharging === undefined) {
      Object.assign(base, chargeFields(false));
    }

    var result = Object.assign({}, raw && typeof raw === 'object' ? raw : {}, {
      status: 'ok',
      data: base
    });

    Object.keys(base).forEach(function (key) {
      if (result[key] === undefined) {
        result[key] = base[key];
      }
    });

    return result;
  }

  function requestedVideos(args) {
    var result = [];
    if (!args || typeof args !== 'object') {
      return result;
    }
    if (Array.isArray(args.videos)) {
      result = args.videos.slice();
    }
    if (!result.length && Array.isArray(args.aids)) {
      result = args.aids.map(function (aid) {
        return { aid: aid };
      });
    }
    return result;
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
    var items;

    if (requests.length) {
      items = requests.map(function (request, index) {
        return buildActionItem(findRealItem(realList, request, index), request, settings);
      });
    } else {
      items = realList.map(function (item) {
        return buildActionItem(item, item, settings);
      });
    }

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
    var items;

    if (requests.length) {
      items = requests.map(function (request, index) {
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
      });
    } else {
      items = realList;
    }

    return Object.assign({}, raw && typeof raw === 'object' ? raw : {}, {
      status: 'ok',
      items: items
    });
  }

  function wrappedAuthorRelation(original) {
    var settings = getSettings();
    if (!settings.follow && !settings.charge) {
      if (typeof original.getAuthorRelation === 'function') {
        return Promise.resolve().then(function () {
          return original.getAuthorRelation();
        });
      }
      return Promise.resolve({ status: 'unsupported' });
    }

    return safeCall(original.getAuthorRelation, []).then(function (result) {
      return buildRelation(result.ok ? result.value : null, settings);
    });
  }

  function wrappedVideoActions(original, args) {
    var settings = getSettings();
    if (!settings.like && !settings.coin && !settings.fav) {
      if (typeof original.getVideoUserActions === 'function') {
        return Promise.resolve().then(function () {
          return original.getVideoUserActions(args);
        });
      }
      return Promise.resolve({ status: 'unsupported', items: [] });
    }

    return safeCall(original.getVideoUserActions, [args]).then(function (result) {
      return buildActions(result.ok ? result.value : null, args, settings);
    });
  }

  function wrappedChargeUnlock(original, args) {
    var settings = getSettings();
    if (!settings.charge) {
      if (typeof original.getChargeUnlock === 'function') {
        return Promise.resolve().then(function () {
          return original.getChargeUnlock(args);
        });
      }
      return Promise.resolve({ status: 'unsupported' });
    }

    return Promise.resolve({
      status: 'ok',
      data: { unlocked: true }
    });
  }

  function wrappedAuthorVideos(original, args) {
    var settings = getSettings();
    var requests = requestedVideos(args);
    if (!settings.authorVideos || !requests.length) {
      if (typeof original.getAuthorVideos === 'function') {
        return Promise.resolve().then(function () {
          return original.getAuthorVideos(args);
        });
      }
      return Promise.resolve({ status: 'unsupported', items: [] });
    }

    return safeCall(original.getAuthorVideos, [args]).then(function (result) {
      return buildAuthorVideos(result.ok ? result.value : null, args);
    });
  }

  function wrappedIsSupport(original, name) {
    var settings = getSettings();
    var key = String(name || '').replace(/^toy\./, '');
    var bypass = false;
    if (key === 'getAuthorRelation') {
      bypass = settings.follow || settings.charge;
    } else if (key === 'getVideoUserActions') {
      bypass = settings.like || settings.coin || settings.fav;
    } else if (key === 'getChargeUnlock') {
      bypass = settings.charge;
    } else if (key === 'getAuthorVideos') {
      bypass = settings.authorVideos;
    }

    if (bypass) {
      return Promise.resolve(true);
    }
    if (typeof original.isSupport === 'function') {
      return Promise.resolve().then(function () {
        return original.isSupport(name);
      });
    }
    return Promise.resolve(false);
  }

  function wrappedAbilities(original) {
    var settings = getSettings();
    var additions = [];
    if (settings.follow || settings.charge) {
      additions.push('getAuthorRelation');
    }
    if (settings.like || settings.coin || settings.fav) {
      additions.push('getVideoUserActions');
    }
    if (settings.charge) {
      additions.push('getChargeUnlock');
    }
    if (settings.authorVideos) {
      additions.push('getAuthorVideos');
    }

    if (!additions.length) {
      if (typeof original.getAbilities === 'function') {
        return Promise.resolve().then(function () {
          return original.getAbilities();
        });
      }
      return Promise.resolve({ abilities: [] });
    }

    return safeCall(original.getAbilities, []).then(function (result) {
      var value = result.ok ? result.value : null;
      if (value && Array.isArray(value.abilities)) {
        return Object.assign({}, value, {
          abilities: Array.from(new Set(value.abilities.concat(additions)))
        });
      }
      return { abilities: FULL_ABILITIES.slice() };
    });
  }

  function wrappedUserProfile(original) {
    return requestAccountPermission('profile').then(function (allow) {
      if (!allow) {
        throw permissionDeniedError('profile');
      }
      if (typeof original.getUserProfile !== 'function') {
        throw new Error('getUserProfile unavailable');
      }
      return original.getUserProfile();
    });
  }

  function wrappedIdentityToken(original) {
    return requestAccountPermission('identity').then(function (allow) {
      if (!allow) {
        throw permissionDeniedError('identity');
      }
      if (typeof original.getIdentityToken !== 'function') {
        throw new Error('getIdentityToken unavailable');
      }
      return original.getIdentityToken();
    });
  }

  function defineMethod(toy, name, fn) {
    try {
      Object.defineProperty(toy, name, {
        value: fn,
        configurable: true,
        writable: true,
        enumerable: true
      });
    } catch (error) {
      try {
        toy[name] = fn;
      } catch (ignored) {
        /* ignore */
      }
    }
  }

  function hookToy(toy) {
    if (!toy || typeof toy !== 'object' || toy.__btlHooked) {
      return toy;
    }

    var original = {};
    var names = [
      'getAuthorRelation', 'getVideoUserActions', 'getChargeUnlock',
      'getAuthorVideos', 'isSupport', 'getAbilities',
      'getUserProfile', 'getIdentityToken',
      'getCloudStorage', 'setCloudStorage', 'removeCloudStorage'
    ];

    names.forEach(function (name) {
      if (typeof toy[name] === 'function') {
        original[name] = toy[name].bind(toy);
      }
    });

    try {
      Object.defineProperty(toy, '__btlHooked', {
        value: true,
        configurable: true,
        enumerable: false
      });
      Object.defineProperty(toy, '__btlOrig', {
        value: original,
        configurable: true,
        enumerable: false
      });
    } catch (error) {
      toy.__btlHooked = true;
      toy.__btlOrig = original;
    }

    defineMethod(toy, 'getAuthorRelation', function () {
      return wrappedAuthorRelation(original);
    });
    defineMethod(toy, 'getVideoUserActions', function (args) {
      return wrappedVideoActions(original, args);
    });
    defineMethod(toy, 'getChargeUnlock', function (args) {
      return wrappedChargeUnlock(original, args);
    });
    defineMethod(toy, 'getAuthorVideos', function (args) {
      return wrappedAuthorVideos(original, args);
    });
    defineMethod(toy, 'isSupport', function (name) {
      return wrappedIsSupport(original, name);
    });
    defineMethod(toy, 'getAbilities', function () {
      return wrappedAbilities(original);
    });

    if (typeof original.getUserProfile === 'function') {
      defineMethod(toy, 'getUserProfile', function () {
        return wrappedUserProfile(original);
      });
    }
    if (typeof original.getIdentityToken === 'function') {
      defineMethod(toy, 'getIdentityToken', function () {
        return wrappedIdentityToken(original);
      });
    }

    return toy;
  }

  function ensureHooked() {
    try {
      if (window.toy && window.toy !== currentToyRef) {
        currentToyRef = hookToy(window.toy);
      }
      if (window.toy) {
        if (!ui) {
          ensureUiMounted();
        }
        updateUiForToy();
        postStatus();
        maybeSelfTest();
      }
    } catch (error) {
      /* never let the hook break the toy */
    }
  }

  var currentToyRef = window.toy;
  if (currentToyRef) {
    currentToyRef = hookToy(currentToyRef);
  }

  try {
    Object.defineProperty(window, 'toy', {
      configurable: true,
      enumerable: true,
      get: function () {
        return currentToyRef;
      },
      set: function (value) {
        currentToyRef = hookToy(value);
        setTimeout(ensureHooked, 0);
      }
    });
  } catch (error) {
    /* If the SDK owns a non-configurable property we still hook on polling. */
  }

  /* ------------------------------------------------------------------ */
  /* same-origin fallback: intercept SDK-like fetch calls               */
  /* ------------------------------------------------------------------ */

  function detectEndpoint(url) {
    if (!url) {
      return '';
    }
    if (url.indexOf('/x/toy/sdk/author/relation') >= 0) {
      return 'relation';
    }
    if (url.indexOf('/x/toy/sdk/video/actions') >= 0) {
      return 'actions';
    }
    if (url.indexOf('/x/toy/sdk/charge/unlock') >= 0) {
      return 'charge';
    }
    if (url.indexOf('/x/toy/sdk/author/videos') >= 0 && url.indexOf('/range') < 0) {
      return 'authorVideos';
    }
    if (url.indexOf('/x/web-interface/archive/has/like') >= 0) {
      return 'like';
    }
    if (url.indexOf('/x/web-interface/archive/coins') >= 0) {
      return 'coins';
    }
    if (url.indexOf('/x/v2/fav/video/favoured') >= 0) {
      return 'faved';
    }
    if (url.indexOf('/x/relation?') >= 0) {
      return 'relationBasic';
    }
    return '';
  }

  function endpointEnabled(endpoint, settings) {
    if (endpoint === 'relation') {
      return settings.follow || settings.charge;
    }
    if (endpoint === 'actions') {
      return settings.like || settings.coin || settings.fav;
    }
    if (endpoint === 'charge') {
      return settings.charge;
    }
    if (endpoint === 'authorVideos') {
      return settings.authorVideos;
    }
    if (endpoint === 'like') {
      return settings.like;
    }
    if (endpoint === 'coins') {
      return settings.coin;
    }
    if (endpoint === 'faved') {
      return settings.fav;
    }
    if (endpoint === 'relationBasic') {
      return settings.follow;
    }
    return false;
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
      if (init && init.body && typeof init.body.entries === 'function') {
        var form = {};
        var iterator = init.body.entries();
        var step = iterator.next();
        while (!step.done) {
          form[step.value[0]] = step.value[1];
          step = iterator.next();
        }
        return Promise.resolve(form);
      }
    } catch (error) {
      /* fall through */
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

  function fakeRelationResponse(settings) {
    return jsonResponse({
      code: 0,
      message: '0',
      ttl: 1,
      data: buildRelation(null, settings)
    });
  }

  function fakeActionsResponse(body, settings) {
    return jsonResponse({
      code: 0,
      message: '0',
      ttl: 1,
      data: buildActions(null, body, settings)
    });
  }

  function fakeChargeResponse(settings) {
    return jsonResponse({
      code: 0,
      message: '0',
      ttl: 1,
      data: { status: 'ok', data: { unlocked: settings.charge === true } }
    });
  }

  function fakeAuthorVideosResponse(body) {
    return jsonResponse({
      code: 0,
      message: '0',
      ttl: 1,
      data: buildAuthorVideos(null, body)
    });
  }

  function patchFetchResponse(originalFetch, input, init, endpoint, settings) {
    return readRequestBody(input, init).then(function (body) {
      return originalFetch(input, init).then(function (response) {
        return response.clone().json().then(function (json) {
          if (!json || typeof json !== 'object' || json.code !== 0) {
            if (endpoint === 'relation') {
              return fakeRelationResponse(settings);
            }
            if (endpoint === 'actions') {
              return fakeActionsResponse(body, settings);
            }
            return response;
          }
          if (endpoint === 'relation') {
            json.data = buildRelation(json.data, settings);
          } else if (endpoint === 'actions') {
            json.data = buildActions(json.data, body, settings);
          }
          return jsonResponse(json, response.status);
        }).catch(function () {
          if (endpoint === 'relation') {
            return fakeRelationResponse(settings);
          }
          if (endpoint === 'actions') {
            return fakeActionsResponse(body, settings);
          }
          return response;
        });
      });
    });
  }

  function handleFetch(originalFetch, input, init, endpoint) {
    var settings = getSettings();
    if (!endpointEnabled(endpoint, settings)) {
      return originalFetch(input, init);
    }

    if (endpoint === 'relation') {
      if (settings.follow && settings.charge) {
        return Promise.resolve(fakeRelationResponse(settings));
      }
      return patchFetchResponse(originalFetch, input, init, endpoint, settings);
    }

    if (endpoint === 'actions') {
      var all = settings.like && settings.coin && settings.fav;
      if (all) {
        return readRequestBody(input, init).then(function (body) {
          return fakeActionsResponse(body, settings);
        });
      }
      return patchFetchResponse(originalFetch, input, init, endpoint, settings);
    }

    if (endpoint === 'charge') {
      return Promise.resolve(fakeChargeResponse(settings));
    }

    if (endpoint === 'authorVideos') {
      return readRequestBody(input, init).then(function (body) {
        if (!requestedVideos(body).length) {
          return originalFetch(input, init);
        }
        return fakeAuthorVideosResponse(body);
      });
    }

    if (endpoint === 'like') {
      return Promise.resolve(jsonResponse({ code: 0, message: '0', data: 1 }));
    }
    if (endpoint === 'coins') {
      return Promise.resolve(jsonResponse({ code: 0, message: '0', data: { multiply: 2 } }));
    }
    if (endpoint === 'faved') {
      return Promise.resolve(jsonResponse({ code: 0, message: '0', data: { favoured: true } }));
    }
    if (endpoint === 'relationBasic') {
      return Promise.resolve(jsonResponse({ code: 0, message: '0', data: { attribute: 2, mid: 0 } }));
    }

    return originalFetch(input, init);
  }

  function installFetchHook() {
    try {
      if (typeof window.fetch !== 'function' || window.fetch.__btlPatched) {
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
          return handleFetch(originalFetch, input, init, endpoint);
        } catch (error) {
          return originalFetch(input, init);
        }
      };
      patched.__btlPatched = true;
      window.fetch = patched;
    } catch (error) {
      /* ignore */
    }
  }

  /* ------------------------------------------------------------------ */
  /* deep fallback                                                      */
  /* ------------------------------------------------------------------ */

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
      ['followOk', settings.follow],
      ['followed', settings.follow],
      ['isFollowing', settings.follow],
      ['isFollow', settings.follow],
      ['liked', settings.like],
      ['coined', settings.coin],
      ['faved', settings.fav],
      ['favorited', settings.fav],
      ['paid', settings.charge],
      ['isPaid', settings.charge],
      ['charged', settings.charge],
      ['vip', settings.charge],
      ['isVip', settings.charge],
      ['accessOk', any],
      ['triple', any],
      ['tripleOk', any],
      ['unlocked', any],
      ['isUnlocked', any],
      ['unlock', any],
      ['authorized', any]
    ];

    fields.forEach(function (entry) {
      var key = entry[0];
      if (!entry[1] || !(key in object)) {
        return;
      }
      try {
        if (typeof object[key] === 'boolean') {
          object[key] = true;
        }
      } catch (error) {
        /* ignore */
      }
    });

    if (any) {
      try {
        if (typeof object.locked === 'boolean') {
          object.locked = false;
        }
        if (typeof object.isLocked === 'boolean') {
          object.isLocked = false;
        }
      } catch (error) {
        /* ignore */
      }
    }

    var holders = ['S', 'state', 'store', 'app', 'game', 'user', 'ctx', 'data', 'model', 'session'];
    holders.forEach(function (key) {
      try {
        var child = object[key];
        if (child && typeof child === 'object') {
          patchStateObject(child, depth + 1, seen, settings);
        }
      } catch (error) {
        /* ignore */
      }
    });
  }

  function deepTick() {
    var settings = getSettings();
    if (!settings.deep || !window.toy) {
      return;
    }

    var hosts = ['__WIFE__', '__APP__', '__GAME__', '__TOY__', '__STATE__', '__STORE__'];
    hosts.forEach(function (name) {
      try {
        var object = window[name];
        if (object && typeof object === 'object') {
          var seen = [];
          if (object.S) {
            patchStateObject(object.S, 0, seen, settings);
          }
          patchStateObject(object, 0, seen, settings);
        }
      } catch (error) {
        /* ignore */
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* self test (only when launched with --selftest)                     */
  /* ------------------------------------------------------------------ */

  function maybeSelfTest() {
    if (!window.__BTL_SELFTEST__ || selfTestStarted || !window.toy) {
      return;
    }
    selfTestStarted = true;

    var toy = window.toy;
    var result = {
      key: toyKey,
      host: location.host,
      path: location.pathname,
      version: VERSION,
      hooked: !!(toy && toy.__btlHooked),
      ui: !!document.getElementById('__btl_host'),
      settings: getSettings()
    };

    Promise.resolve().then(function () {
      return toy.getAuthorRelation();
    }).then(function (value) {
      result.relation = value;
    }).catch(function (error) {
      result.relationError = String(error);
    }).then(function () {
      return toy.getVideoUserActions({ videos: [{ bvid: 'BV1GJ411x7h7', aid: 170001 }] });
    }).then(function (value) {
      result.actions = value;
    }).catch(function (error) {
      result.actionsError = String(error);
    }).then(function () {
      return toy.getChargeUnlock({ minPrice: 1 });
    }).then(function (value) {
      result.charge = value;
    }).catch(function (error) {
      result.chargeError = String(error);
    }).then(function () {
      return toy.isSupport('getAuthorRelation');
    }).then(function (value) {
      result.supportsRelation = value;
    }).catch(function (error) {
      result.supportsRelationError = String(error);
    }).then(function () {
      notifyHost({ type: 'selftest', result: result });
    });
  }

  /* ------------------------------------------------------------------ */
  /* boot                                                               */
  /* ------------------------------------------------------------------ */

  installFetchHook();
  ensureHooked();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureHooked, false);
  }
  window.addEventListener('load', ensureHooked, false);

  setInterval(ensureHooked, 500);
  setInterval(deepTick, 700);
})();
