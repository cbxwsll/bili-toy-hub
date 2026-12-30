(function () {
  'use strict';

  var frame = document.getElementById('toy-frame');
  var loading = document.getElementById('toy-loading');
  var hint = document.getElementById('toy-loading-hint');
  var timer = null;

  function done() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (loading) {
      loading.hidden = true;
    }
  }

  if (!frame) {
    done();
    return;
  }

  frame.addEventListener('load', done);
  timer = setTimeout(function () {
    if (hint) {
      hint.textContent = '加载时间较长，可以刷新或返回 Toy 广场';
    }
  }, 12000);

  // Some mobile browsers restore a hidden frame from cache without firing
  // load again; clear the overlay if the frame already has a page.
  try {
    if (frame.contentDocument && frame.contentDocument.readyState === 'complete') {
      done();
    }
  } catch (error) {
    /* cross-origin is not expected here */
  }
})();
