const fs = require('fs');
const path = require('path');
const vm = require('vm');

const code = fs.readFileSync(path.join(__dirname, '..', 'web', 'inject.js'), 'utf8');
const storage = new Map();
const hostMessages = [];
const windowListeners = [];
const permissionRequests = [];
const chromeListeners = [];

function dispatch(message) {
  const event = { data: message, source: win };
  for (const listener of windowListeners.slice()) {
    if (listener.type === 'message') {
      try {
        listener.fn(event);
      } catch (error) {
        console.error('message listener error:', error);
      }
    }
  }
}

const win = {
  addEventListener(type, listener) {
    windowListeners.push({ type, fn: listener });
  },
  removeEventListener() {},
  postMessage(message) {
    if (message && message.type === 'accountPermissionRequest') {
      permissionRequests.push(message);
      return;
    }
    dispatch(message);
  },
  chrome: {
    webview: {
      postMessage(message) {
        hostMessages.push(message);
      },
      addEventListener(type, listener) {
        chromeListeners.push(listener);
      }
    }
  },
  frames: [],
  setTimeout,
  clearTimeout,
  console
};
win.top = win;
win.window = win;
win.self = win;

const document = {
  readyState: 'complete',
  documentElement: null,
  title: 'Test Toy',
  addEventListener() {},
  createElement() {
    throw new Error('DOM is not expected in this unit test');
  }
};

const location = {
  host: 'www.bilibilitoy.com',
  hostname: 'www.bilibilitoy.com',
  pathname: '/toy/unit-test/1/index.html',
  href: 'https://www.bilibilitoy.com/toy/unit-test/1/index.html'
};

const localStorage = {
  getItem(key) {
    return storage.has(key) ? storage.get(key) : null;
  },
  setItem(key, value) {
    storage.set(key, String(value));
  },
  removeItem(key) {
    storage.delete(key);
  }
};

const sandbox = {
  window: win,
  document,
  location,
  localStorage,
  setTimeout,
  clearTimeout,
  setInterval() {
    return 0;
  },
  clearInterval() {},
  console,
  Map,
  Set,
  Promise,
  Object,
  Array,
  JSON,
  Math,
  Date,
  Error,
  String,
  Number,
  Boolean,
  RegExp,
  parseInt,
  parseFloat,
  isNaN,
  isFinite,
  Response: function () {}
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: 'inject.js' });

function assert(condition, message) {
  if (!condition) {
    throw new Error('ASSERT FAILED: ' + message);
  }
  console.log('ok - ' + message);
}

const calls = {
  authorRelation: 0,
  videoActions: 0,
  charge: 0,
  profile: 0,
  cloud: 0
};

const toy = {
  getAuthorRelation() {
    calls.authorRelation++;
    return Promise.resolve({
      status: 'ok',
      data: { isFollowing: false, attribute: 0, isCharging: false }
    });
  },
  getVideoUserActions(args) {
    calls.videoActions++;
    return Promise.resolve({
      status: 'ok',
      items: (args.videos || []).map(function (video) {
        return { bvid: video.bvid, liked: false, coinCount: 0, favorited: false };
      })
    });
  },
  getChargeUnlock() {
    calls.charge++;
    return Promise.resolve({ status: 'ok', data: { unlocked: false } });
  },
  getAuthorVideos() {
    return Promise.resolve({ status: 'ok', items: [] });
  },
  isSupport() {
    return Promise.resolve(false);
  },
  getAbilities() {
    return Promise.resolve({ abilities: [] });
  },
  getUserProfile() {
    calls.profile++;
    return Promise.resolve({ nickname: 'RealAccount', avatar: 'https://example.invalid/a.jpg', level: 5 });
  },
  getIdentityToken() {
    return Promise.resolve('real-identity-token');
  },
  getCloudStorage() {
    calls.cloud++;
    return Promise.resolve({ save: 'real-cloud-save' });
  },
  setCloudStorage() {
    return Promise.resolve();
  },
  removeCloudStorage() {
    return Promise.resolve();
  }
};

(async function () {
  win.toy = toy;
  await new Promise(function (resolve) {
    setTimeout(resolve, 20);
  });

  assert(win.toy.__btlHooked === true, 'window.toy is hooked');
  assert(typeof win.toy.__btlOrig.getCloudStorage === 'function', 'cloud originals are captured');

  const relation = await win.toy.getAuthorRelation();
  assert(relation.status === 'ok', 'relation status is ok');
  assert(relation.data.isFollowing === true, 'follow bypass is forced true');
  assert(relation.data.attribute === 2, 'follow attribute is forced to 2');
  assert(relation.data.isCharging === true, 'charge bypass is forced true');
  assert(calls.authorRelation === 1, 'real relation method was consulted for account data');

  const actions = await win.toy.getVideoUserActions({
    videos: [{ bvid: 'BV1GJ411x7h7', aid: 170001 }]
  });
  assert(actions.status === 'ok', 'actions status is ok');
  assert(actions.items.length === 1, 'actions returned one item');
  assert(actions.items[0].liked === true, 'like bypass is forced true');
  assert(actions.items[0].coinCount === 2, 'coin count is forced to 2');
  assert(actions.items[0].favorited === true, 'favorite bypass is forced true');
  assert(actions.items[0].bvid === 'BV1GJ411x7h7', 'requested bvid is preserved');

  const charge = await win.toy.getChargeUnlock({ minPrice: 1 });
  assert(charge.data && charge.data.unlocked === true, 'charge unlock is forced true');

  const authorVideos = await win.toy.getAuthorVideos({
    videos: [{ bvid: 'BV1xx411c7mD', aid: 2 }]
  });
  assert(authorVideos.status === 'ok', 'author videos status is ok');
  assert(authorVideos.items[0].bvid === 'BV1xx411c7mD', 'author video request is echoed');

  const profilePromise = win.toy.getUserProfile();
  await new Promise(function (resolve) {
    setTimeout(resolve, 10);
  });
  assert(permissionRequests.length === 1, 'account profile requested permission');
  dispatch({
    __btl: true,
    type: 'accountPermissionResponse',
    id: permissionRequests[0].id,
    kind: 'profile',
    allow: true
  });
  const profile = await profilePromise;
  assert(profile.nickname === 'RealAccount', 'profile data is real, not fabricated');
  assert(calls.profile === 1, 'real getUserProfile was called after permission');
  assert(profile.isLogin === undefined, 'no synthetic isLogin field is added');

  await win.toy.getUserProfile();
  assert(permissionRequests.length === 1, 'permission is cached for this page session');

  const cloud = await win.toy.__btlOrig.getCloudStorage();
  assert(cloud.save === 'real-cloud-save', 'gear can read the real official cloud storage');

  storage.set('__biliToyLauncher.settings.v1', JSON.stringify({
    'slug:unit-test': {
      follow: false,
      charge: false,
      like: false,
      coin: true,
      fav: true,
      authorVideos: true,
      deep: false
    }
  }));

  const realRelation = await win.toy.getAuthorRelation();
  assert(realRelation.data.isFollowing === false, 'follow off passes through the real value');
  assert(realRelation.data.isCharging === false, 'charge off passes through the real value');

  const mixedActions = await win.toy.getVideoUserActions({
    videos: [{ bvid: 'BV1GJ411x7h7', aid: 170001 }]
  });
  assert(mixedActions.items[0].liked === false, 'like off keeps the real false value');
  assert(mixedActions.items[0].coinCount === 2, 'coin on still forces 2');
  assert(mixedActions.items[0].favorited === true, 'favorite on still forces true');

  console.log('ALL INJECT TESTS PASSED');
})().catch(function (error) {
  console.error(error);
  process.exitCode = 1;
});
