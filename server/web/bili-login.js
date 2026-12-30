(function () {
  'use strict';

  var wrap = document.getElementById('loginFormWrap');
  var accountBox = document.getElementById('accountBox');
  var accountName = document.getElementById('accountName');
  var accountMeta = document.getElementById('accountMeta');
  var logoutBtn = document.getElementById('logoutBtn');
  var tabs = Array.prototype.slice.call(document.querySelectorAll('.seg__btn'));
  var captchaWrap = document.getElementById('captchaWrap');
  var captchaLabel = document.getElementById('captchaLabel');
  var captchaBox = document.getElementById('captchaBox');
  var statusEl = document.getElementById('status');

  var smsForm = document.getElementById('smsForm');
  var smsCid = document.getElementById('smsCid');
  var smsTel = document.getElementById('smsTel');
  var sendSmsBtn = document.getElementById('sendSmsBtn');
  var smsHint = document.getElementById('smsHint');
  var smsCode = document.getElementById('smsCode');
  var smsLoginBtn = document.getElementById('smsLoginBtn');

  var passwordForm = document.getElementById('passwordForm');
  var usernameInput = document.getElementById('username');
  var passwordInput = document.getElementById('password');
  var submitBtn = document.getElementById('submitBtn');

  var qrPanel = document.getElementById('qrPanel');
  var qrCanvas = document.getElementById('qrCanvas');
  var qrStatus = document.getElementById('qrStatus');
  var qrRefreshBtn = document.getElementById('qrRefreshBtn');

  var activeMethod = 'sms';
  var captchaInfo = null;
  var captchaVerified = false;
  var captchaInstance = null;
  var geetestPromise = null;
  var captchaEpoch = 0;
  var smsState = { captchaKey: '', cid: '', tel: '', cooldown: 0, timer: null, sending: false };
  var qrState = { timer: null, epoch: 0, key: '', generating: false };
  var nextUrl = safeNext();

  function safeNext() {
    var raw = '';
    try {
      raw = new URLSearchParams(location.search).get('next') || '';
    } catch (error) {
      raw = '';
    }
    if (!raw) {
      return './';
    }
    try {
      var target = new URL(raw, location.href);
      if (target.origin === location.origin) {
        return target.pathname + target.search + target.hash;
      }
    } catch (error) {
      return './';
    }
    return './';
  }

  function setStatus(message, tone) {
    statusEl.textContent = message || '';
    statusEl.className = 'status' + (tone ? ' ' + tone : '');
  }

  function api(path, options) {
    return fetch(path, Object.assign({
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    }, options || {})).then(function (response) {
      return response.text().then(function (text) {
        var data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch (error) {
          data = null;
        }
        if (!response.ok || !data || data.ok === false) {
          var message = (data && (data.error || data.message)) || ('请求失败（HTTP ' + response.status + '）');
          var error = new Error(message);
          error.status = response.status;
          throw error;
        }
        return data || {};
      });
    });
  }

  function maskPhone(tel) {
    var text = String(tel || '');
    if (text.length <= 7) {
      return text;
    }
    return text.slice(0, 3) + '****' + text.slice(-4);
  }

  function normalizeTelValue() {
    return smsTel.value.replace(/[\s-]+/g, '');
  }

  function clearCaptcha() {
    captchaEpoch += 1;
    captchaVerified = false;
    captchaInfo = null;
    if (captchaInstance && typeof captchaInstance.reset === 'function') {
      try { captchaInstance.reset(); } catch (error) { /* ignore */ }
    }
    captchaInstance = null;
    captchaBox.innerHTML = '';
    updateSmsControls();
  }

  function updateSmsControls() {
    if (smsState.sending) {
      sendSmsBtn.textContent = '发送中…';
      sendSmsBtn.disabled = true;
      return;
    }
    if (smsState.cooldown > 0) {
      sendSmsBtn.textContent = '重新获取（' + smsState.cooldown + 's）';
      sendSmsBtn.disabled = true;
      return;
    }
    sendSmsBtn.textContent = '获取验证码';
    sendSmsBtn.disabled = !captchaVerified || activeMethod !== 'sms';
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

  function startCaptcha(label) {
    clearCaptcha();
    captchaLabel.textContent = label;
    var epoch = captchaEpoch;
    setStatus('正在获取 B 站验证码…', '');
    api('api/bili/web/captcha').then(function (data) {
      if (epoch !== captchaEpoch || activeMethod === 'qr') {
        return null;
      }
      captchaInfo = data;
      return loadGeetest();
    }).then(function () {
      if (epoch !== captchaEpoch || activeMethod === 'qr') {
        return;
      }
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
        if (epoch !== captchaEpoch) {
          return;
        }
        captchaInstance = instance;
        instance.appendTo(captchaBox);
        instance.onReady(function () {
          if (epoch !== captchaEpoch) {
            return;
          }
          setStatus(activeMethod === 'sms' ? '请完成极验验证，然后获取短信验证码' : '请完成极验验证，然后登录', '');
        });
        instance.onSuccess(function () {
          if (epoch !== captchaEpoch) {
            return;
          }
          var result = instance.getValidate();
          if (!result) {
            captchaVerified = false;
            setStatus('验证码结果为空，请刷新验证码', 'error');
            updateSmsControls();
            return;
          }
          captchaInfo.challenge = result.geetest_challenge;
          captchaInfo.validate = result.geetest_validate;
          captchaInfo.seccode = result.geetest_seccode;
          captchaVerified = true;
          setStatus(activeMethod === 'sms' ? '验证码已通过，可以获取短信' : '验证码已通过，可以登录', 'success');
          updateSmsControls();
        });
        instance.onError(function () {
          if (epoch !== captchaEpoch) {
            return;
          }
          captchaVerified = false;
          setStatus('验证码加载异常，请刷新验证码', 'error');
          updateSmsControls();
        });
      });
    }).catch(function (error) {
      if (epoch !== captchaEpoch) {
        return;
      }
      captchaVerified = false;
      setStatus(error && error.message ? error.message : '获取 B 站验证码失败', 'error');
      updateSmsControls();
    });
  }

  function stopQr() {
    qrState.epoch += 1;
    qrState.key = '';
    qrState.generating = false;
    if (qrState.timer) {
      clearTimeout(qrState.timer);
      qrState.timer = null;
    }
  }

  function drawQr(text) {
    if (!window.QRCode || typeof window.QRCode.toCanvas !== 'function') {
      qrStatus.textContent = '二维码组件加载失败，请刷新页面后重试';
      return false;
    }
    try {
      window.QRCode.toCanvas(qrCanvas, text, {
        width: 220,
        margin: 1,
        color: { dark: '#141210', light: '#fffdf4' }
      }, function (error) {
        if (error) {
          qrStatus.textContent = '二维码生成失败，请点击刷新';
        }
      });
      return true;
    } catch (error) {
      qrStatus.textContent = '二维码生成失败，请点击刷新';
      return false;
    }
  }

  function scheduleQrPoll(epoch, key, delay) {
    if (epoch !== qrState.epoch || activeMethod !== 'qr') {
      return;
    }
    if (qrState.timer) {
      clearTimeout(qrState.timer);
    }
    qrState.timer = setTimeout(function () {
      qrState.timer = null;
      pollQr(epoch, key);
    }, delay || 2000);
  }

  function pollQr(epoch, key) {
    if (epoch !== qrState.epoch || activeMethod !== 'qr' || !key) {
      return;
    }
    api('api/bili/web/qrcode/poll?qrcode_key=' + encodeURIComponent(key)).then(function (data) {
      if (epoch !== qrState.epoch || activeMethod !== 'qr') {
        return;
      }
      if (data.status === 'success') {
        qrStatus.textContent = '登录成功，正在返回…';
        stopQr();
        setTimeout(function () {
          location.replace(nextUrl);
        }, 450);
        return;
      }
      if (data.status === 'scanned') {
        qrStatus.textContent = '已扫码，请在手机上确认登录';
        scheduleQrPoll(epoch, key, 1600);
        return;
      }
      if (data.status === 'expired') {
        qrStatus.textContent = '二维码已失效，请点击刷新二维码';
        qrRefreshBtn.disabled = false;
        return;
      }
      if (data.status === 'pending') {
        qrStatus.textContent = '请使用 B 站手机客户端扫码';
        scheduleQrPoll(epoch, key, 1800);
        return;
      }
      qrStatus.textContent = data.message || '扫码状态异常，请刷新二维码';
      qrRefreshBtn.disabled = false;
    }).catch(function (error) {
      if (epoch !== qrState.epoch || activeMethod !== 'qr') {
        return;
      }
      qrStatus.textContent = '状态查询失败，正在重试…';
      scheduleQrPoll(epoch, key, 3000);
    });
  }

  function startQr() {
    stopQr();
    var epoch = qrState.epoch;
    qrRefreshBtn.disabled = true;
    qrStatus.textContent = '正在生成二维码…';
    api('api/bili/web/qrcode').then(function (data) {
      if (epoch !== qrState.epoch || activeMethod !== 'qr') {
        return;
      }
      qrState.key = data.qrcode_key;
      var drawn = drawQr(data.url);
      qrRefreshBtn.disabled = false;
      if (drawn) {
        qrStatus.textContent = '请使用 B 站手机客户端扫码';
        scheduleQrPoll(epoch, data.qrcode_key, 2200);
      }
    }).catch(function (error) {
      if (epoch !== qrState.epoch) {
        return;
      }
      qrRefreshBtn.disabled = false;
      qrStatus.textContent = error && error.message ? error.message : '二维码生成失败，请刷新';
    });
  }

  function setMethod(method) {
    if (method !== 'sms' && method !== 'password' && method !== 'qr') {
      method = 'sms';
    }
    activeMethod = method;
    tabs.forEach(function (tab) {
      var active = tab.getAttribute('data-method') === method;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    smsForm.hidden = method !== 'sms';
    passwordForm.hidden = method !== 'password';
    qrPanel.hidden = method !== 'qr';
    captchaWrap.hidden = method === 'qr';
    setStatus('', '');
    if (method === 'qr') {
      clearCaptcha();
      startQr();
    } else {
      stopQr();
      startCaptcha(method === 'sms' ? '极验验证（发送短信前）' : '极验验证（密码登录前）');
    }
    updateSmsControls();
  }

  function showAccount(me) {
    if (me && me.bili) {
      var bili = me.bili;
      accountBox.hidden = false;
      accountName.textContent = bili.uname || 'B 站用户';
      accountMeta.textContent = 'B 站 MID ' + bili.mid + ' · LV' + (Number(bili.level) || 0) + ' · 已保留登录状态';
      wrap.hidden = true;
      setStatus('已登录 B 站账号，无需重复输入。', 'success');
      return true;
    }
    if (me && me.user) {
      setStatus('检测到站点账号，登录 B 站后会自动合并收藏与云存档。', '');
    }
    return false;
  }

  function loadMe() {
    return api('api/auth/me').then(function (me) {
      if (!showAccount(me)) {
        setMethod(initialMethod());
      }
    }).catch(function (error) {
      setMethod(initialMethod());
      if (error.status !== 401) {
        setStatus(error.message || '无法读取账号状态', 'error');
      }
    });
  }

  function initialMethod() {
    try {
      var method = new URLSearchParams(location.search).get('method');
      if (method === 'sms' || method === 'password' || method === 'qr') {
        return method;
      }
    } catch (error) {
      /* ignore */
    }
    return 'sms';
  }

  function startSmsCooldown() {
    smsState.cooldown = 60;
    if (smsState.timer) {
      clearInterval(smsState.timer);
    }
    smsState.timer = setInterval(function () {
      smsState.cooldown -= 1;
      if (smsState.cooldown <= 0) {
        smsState.cooldown = 0;
        clearInterval(smsState.timer);
        smsState.timer = null;
        updateSmsControls();
        if (activeMethod === 'sms' && !captchaVerified) {
          startCaptcha('极验验证（发送短信前）');
        }
        return;
      }
      updateSmsControls();
    }, 1000);
    updateSmsControls();
  }

  function smsPhoneChanged() {
    if (!smsState.captchaKey) {
      return;
    }
    var cid = smsCid.value;
    var tel = normalizeTelValue();
    if (cid !== smsState.cid || tel !== smsState.tel) {
      smsState.captchaKey = '';
      smsState.cid = '';
      smsState.tel = '';
      smsHint.textContent = '手机号已改变，请重新获取验证码';
    }
  }

  function sendSmsCode() {
    if (activeMethod !== 'sms' || smsState.sending || smsState.cooldown > 0) {
      return;
    }
    var cid = smsCid.value;
    var tel = normalizeTelValue();
    if (!tel) {
      setStatus('请输入 B 站绑定手机号', 'error');
      return;
    }
    if (!captchaVerified || !captchaInfo || !captchaInfo.validate || !captchaInfo.seccode) {
      setStatus('请先完成极验验证，再获取短信验证码', 'error');
      return;
    }
    smsState.sending = true;
    updateSmsControls();
    setStatus('正在请求 B 站发送短信…', '');
    api('api/bili/web/sms/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        cid: cid,
        tel: tel,
        token: captchaInfo.token,
        challenge: captchaInfo.challenge,
        validate: captchaInfo.validate,
        seccode: captchaInfo.seccode
      })
    }).then(function (data) {
      smsState.captchaKey = data.captcha_key;
      smsState.cid = cid;
      smsState.tel = tel;
      smsHint.textContent = '验证码已发送至 ' + maskPhone(tel) + '，5 分钟内有效';
      setStatus('短信验证码已发送，请查收并输入', 'success');
      captchaVerified = false;
      try {
        localStorage.setItem('toyhub.bili.lastCid', cid);
        localStorage.setItem('toyhub.bili.lastTel', tel);
      } catch (error) { /* ignore */ }
      startSmsCooldown();
    }).catch(function (error) {
      setStatus(error && error.message ? error.message : '发送短信验证码失败', 'error');
      if (activeMethod === 'sms') {
        startCaptcha('极验验证（发送短信前）');
      }
    }).then(function () {
      smsState.sending = false;
      updateSmsControls();
    });
  }

  function loginWithSms(event) {
    event.preventDefault();
    if (smsLoginBtn.disabled) {
      return;
    }
    if (!smsState.captchaKey) {
      setStatus('请先完成极验验证并获取短信验证码', 'error');
      return;
    }
    var code = smsCode.value.trim();
    if (!/^[0-9]{4,8}$/.test(code)) {
      setStatus('请输入正确的短信验证码', 'error');
      return;
    }
    smsLoginBtn.disabled = true;
    smsLoginBtn.textContent = '正在登录…';
    setStatus('正在向 B 站提交短信验证码…', '');
    api('api/bili/web/sms/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        cid: smsState.cid,
        tel: smsState.tel,
        code: code,
        captcha_key: smsState.captchaKey
      })
    }).then(function () {
      smsCode.value = '';
      smsState.captchaKey = '';
      setStatus('登录成功，正在返回…', 'success');
      setTimeout(function () {
        location.replace(nextUrl);
      }, 450);
    }).catch(function (error) {
      setStatus(error && error.message ? error.message : '短信验证码登录失败', 'error');
    }).then(function () {
      smsLoginBtn.disabled = false;
      smsLoginBtn.textContent = '登录 B 站';
    });
  }

  function loginWithPassword(event) {
    event.preventDefault();
    if (submitBtn.disabled) {
      return;
    }
    var username = usernameInput.value.trim();
    var password = passwordInput.value;
    if (!username || !password) {
      setStatus('请输入 B 站账号和密码', 'error');
      return;
    }
    if (!captchaVerified || !captchaInfo || !captchaInfo.validate || !captchaInfo.seccode) {
      setStatus('请先完成极验验证', 'error');
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = '正在登录…';
    setStatus('正在向 B 站验证账号…', '');
    api('api/bili/web/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        username: username,
        password: password,
        token: captchaInfo.token,
        challenge: captchaInfo.challenge,
        validate: captchaInfo.validate,
        seccode: captchaInfo.seccode
      })
    }).then(function () {
      passwordInput.value = '';
      try {
        localStorage.setItem('toyhub.bili.lastUser', username.slice(0, 255));
      } catch (error) { /* ignore */ }
      setStatus('登录成功，正在返回…', 'success');
      setTimeout(function () {
        location.replace(nextUrl);
      }, 450);
    }).catch(function (error) {
      captchaVerified = false;
      setStatus(error && error.message ? error.message : 'B 站登录失败', 'error');
      if (activeMethod === 'password') {
        startCaptcha('极验验证（密码登录前）');
      }
    }).then(function () {
      submitBtn.disabled = false;
      submitBtn.textContent = '登录 B 站';
    });
  }

  tabs.forEach(function (tab) {
    tab.addEventListener('click', function () {
      setMethod(tab.getAttribute('data-method'));
    });
  });
  smsForm.addEventListener('submit', loginWithSms);
  passwordForm.addEventListener('submit', loginWithPassword);
  sendSmsBtn.addEventListener('click', sendSmsCode);
  smsTel.addEventListener('input', smsPhoneChanged);
  smsTel.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      sendSmsCode();
    }
  });
  smsCid.addEventListener('change', smsPhoneChanged);
  smsCode.addEventListener('input', function () {
    smsCode.value = smsCode.value.replace(/[^0-9]/g, '').slice(0, 8);
  });
  qrRefreshBtn.addEventListener('click', function () {
    if (activeMethod === 'qr') {
      startQr();
    }
  });
  logoutBtn.addEventListener('click', function () {
    logoutBtn.disabled = true;
    setStatus('正在退出 B 站登录…', '');
    api('api/bili/web/logout', { method: 'POST' }).then(function () {
      location.reload();
    }).catch(function (error) {
      logoutBtn.disabled = false;
      setStatus(error.message || '退出失败', 'error');
    });
  });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      if (qrState.timer) {
        clearTimeout(qrState.timer);
        qrState.timer = null;
      }
    } else if (activeMethod === 'qr' && qrState.key) {
      scheduleQrPoll(qrState.epoch, qrState.key, 800);
    }
  });

  try {
    var lastUser = localStorage.getItem('toyhub.bili.lastUser');
    if (lastUser) {
      usernameInput.value = lastUser;
    }
    var lastTel = localStorage.getItem('toyhub.bili.lastTel');
    var lastCid = localStorage.getItem('toyhub.bili.lastCid');
    if (lastTel) {
      smsTel.value = lastTel;
    }
    if (lastCid) {
      smsCid.value = lastCid;
    }
  } catch (error) { /* ignore */ }

  loadMe();
})();
