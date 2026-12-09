// Login page: POST /auth/login, then go to ?next= (same-site paths only).
(function () {
  const form = document.getElementById('login-form');
  const errEl = document.getElementById('login-error');
  const btn = document.getElementById('login-submit');

  function nextUrl() {
    const n = new URLSearchParams(location.search).get('next');
    return n && n.startsWith('/') && !n.startsWith('//') && !n.includes('\\') ? n : '/';
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errEl.hidden = true;
    btn.disabled = true;
    try {
      const res = await fetch('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: form.username.value,
          password: form.password.value,
        }),
      });
      if (res.ok) {
        location.replace(nextUrl());
        return;
      }
      const data = await res.json().catch(() => ({}));
      errEl.textContent = data.detail || `Sign-in failed (${res.status})`;
      errEl.hidden = false;
      form.password.value = '';
      form.password.focus();
    } catch (err) {
      errEl.textContent = 'Could not reach the server';
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  // Request an account: POST /auth/request-account (creates an inactive user).
  const reqForm = document.getElementById('request-form');
  const reqMsg = document.getElementById('request-msg');
  const reqBtn = document.getElementById('request-submit');

  function showForm(request) {
    form.hidden = request;
    reqForm.hidden = !request;
    (request ? reqForm.display_name : form.username).focus();
  }
  document.getElementById('show-request').addEventListener('click', () => showForm(true));
  document.getElementById('show-login').addEventListener('click', () => showForm(false));

  function reqMessage(text, ok) {
    reqMsg.textContent = text;
    reqMsg.className = ok ? 'ok' : '';
    reqMsg.hidden = false;
  }

  reqForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    reqMsg.hidden = true;
    reqBtn.disabled = true;
    try {
      const res = await fetch('/auth/request-account', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          display_name: reqForm.display_name.value,
          email: reqForm.email.value,
          username: reqForm.username.value,
          password: reqForm.password.value,
          message: reqForm.message.value,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        reqForm.reset();
        reqMessage(data.detail || 'Request received.', true);
        return;
      }
      // FastAPI validation errors arrive as a list rather than a string.
      reqMessage(typeof data.detail === 'string' ? data.detail
                 : `Request failed (${res.status})`, false);
    } catch (err) {
      reqMessage('Could not reach the server', false);
    } finally {
      reqBtn.disabled = false;
    }
  });
})();
