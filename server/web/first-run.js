(function () {
  'use strict';

  var KEY = 'toyhub.firstRunAck.v1';
  var modal = document.getElementById('firstRunModal');
  if (!modal) {
    return;
  }

  var ack = document.getElementById('firstRunAck');
  var footer = document.getElementById('footerDisclaimer');

  function acknowledged() {
    try {
      return localStorage.getItem(KEY) === '1';
    } catch (error) {
      return false;
    }
  }

  function remember() {
    try {
      localStorage.setItem(KEY, '1');
    } catch (error) {
      /* localStorage may be blocked; the notice will simply show again. */
    }
  }

  function show() {
    modal.hidden = false;
    if (ack) {
      try {
        ack.focus();
      } catch (error) {
        /* ignore */
      }
    }
  }

  function hide() {
    modal.hidden = true;
  }

  if (!acknowledged()) {
    show();
  }

  if (ack) {
    ack.addEventListener('click', function () {
      remember();
      hide();
    });
  }

  if (footer) {
    footer.addEventListener('click', function (event) {
      event.preventDefault();
      show();
    });
  }
})();
