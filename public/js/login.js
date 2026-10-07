// Login page: the 8-digit code is printed in the server log each time this page loads (home only).
(function () {
  'use strict';
  const input = document.getElementById('code');
  const status = document.getElementById('status');
  const button = document.getElementById('submit');
  let busy = false;

  async function submit() {
    const code = input.value.replace(/\D/g, '');
    if (code.length !== 8) {
      status.textContent = 'Enter all 8 digits';
      return;
    }
    if (busy) return;
    busy = true;
    status.textContent = 'Checking…';
    try {
      const res = await fetch('/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok && body.ok) {
        location.replace('/');
        return;
      }
      input.value = '';
      status.textContent = body.error || 'Login failed (' + res.status + ')';
    } catch (err) {
      status.textContent = 'Network error';
    } finally {
      busy = false;
    }
  }

  button.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    }
  });
})();
