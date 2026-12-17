'use strict';

// Starts the real app on a free port with a throwaway database and gives a
// tiny browser: it keeps cookies, remembers the CSRF token from the last page,
// and can post forms and upload files.
const { createApp } = require('../src/app');

function startApp(options = {}) {
  const app = createApp({ dbFile: ':memory:', ...options });
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      const cookies = new Map();
      let csrf = '';

      async function request(path, opts = {}) {
        const headers = { ...(opts.headers || {}) };
        if (cookies.size) headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
        const res = await fetch(base + path, { redirect: 'manual', ...opts, headers });
        for (const line of res.headers.getSetCookie()) {
          const [pair] = line.split(';');
          const i = pair.indexOf('=');
          cookies.set(pair.slice(0, i), pair.slice(i + 1));
        }
        const type = res.headers.get('content-type') || '';
        const body = /text|json|html/.test(type) ? await res.text() : Buffer.from(await res.arrayBuffer());
        const token = typeof body === 'string' && /name="csrf-token" content="([^"]+)"/.exec(body);
        if (token) csrf = token[1];
        return { status: res.status, location: res.headers.get('location'), headers: res.headers, body };
      }

      const get = (path) => request(path);
      const post = (path, fields = {}) =>
        request(path, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ _csrf: csrf, ...fields }).toString(),
        });
      const upload = (path, field, bytes, filename, fields = {}) => {
        const form = new FormData();
        for (const [k, v] of Object.entries(fields)) form.append(k, v);
        form.append(field, new Blob([bytes]), filename);
        const sep = path.includes('?') ? '&' : '?';
        return request(`${path}${sep}_csrf=${encodeURIComponent(csrf)}`, { method: 'POST', body: form });
      };
      const signUp = async () => {
        await get('/setup');
        await post('/setup', { password: 'correct horse', confirm: 'correct horse' });
        await get('/');
      };

      resolve({
        app,
        db: app.ctx.db,
        base,
        get,
        post,
        upload,
        request,
        signUp,
        csrf: () => csrf,
        flash: async () => {
          // The flash message shows on the next page.
          const page = await get('/settings');
          const m = /class="flash flash-(\w+)"[\s\S]*?<span>([^<]*)<\/span>/.exec(page.body);
          return m ? { type: m[1], message: m[2] } : null;
        },
        clearCookies: () => cookies.clear(),
        close: () => new Promise((done) => server.close(() => (app.close(), done()))),
      });
    });
  });
}

module.exports = { startApp };
