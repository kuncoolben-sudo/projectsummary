/* บันทึกและซิงก์ "โครงการที่บันทึกไว้" กับ Google Drive ของผู้ใช้
 *
 * - เข้าสู่ระบบด้วย Google Identity Services และขอสิทธิ์ drive.file เท่านั้น
 *   คือเห็นเฉพาะไฟล์ที่ระบบนี้สร้าง ไม่เห็นไฟล์อื่นใน Drive ของผู้ใช้
 * - ใน Drive มีโฟลเดอร์ "ระบบเสนอและสรุปโครงการ": โครงการละ 1 ไฟล์ .json และรูปภาพอยู่ในโฟลเดอร์ย่อย "รูปภาพ"
 *   รูปที่อยู่ใน Drive แล้วไม่อัปโหลดซ้ำ ทุกไฟล์ติดป้าย appProperties ที่มีแต่ระบบนี้มองเห็น
 *   จึงหาเจอแม้ผู้ใช้ย้ายหรือเปลี่ยนชื่อไฟล์
 * - ซิงก์: โครงการที่แก้ไขฝั่งเดียวใช้ฉบับที่แก้ไข ถ้าแก้ไขทั้งในเครื่องและใน Drive ก่อนซิงก์
 *   ใช้ฉบับที่ใหม่กว่า และเก็บอีกฉบับไว้เป็นสำเนา ลบโครงการในเครื่องหนึ่ง = ย้ายไฟล์ใน Drive ไปถังขยะ
 *   แล้วเครื่องอื่นลบตามเมื่อซิงก์
 */
(function () {
  'use strict';

  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const API = 'https://www.googleapis.com/drive/v3';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
  const GSI_SRC = 'https://accounts.google.com/gsi/client';
  const FOLDER = 'application/vnd.google-apps.folder';
  const FOLDER_NAMES = { root: 'ระบบเสนอและสรุปโครงการ', photos: 'รูปภาพ' };
  const FORMAT = 'projectsummary-drive';
  const REF = 'drive-photo:';
  const REF_RE = /^drive-photo:([0-9a-f]{64})$/;
  const INLINE_MAX = 4096;               // shorter data: URLs stay inside the project file
  const RESUMABLE_MIN = 4 * 1024 * 1024; // larger files go up as a resumable upload
  const PHOTO_GRACE = 60 * 60 * 1000;    // a photo no project uses is trashed only once it is this old
  const AUTH_TIMEOUT = 5 * 60 * 1000;    // stop waiting for a sign-in window Google never reported closed
  const LINK_KEY = 'project-summary:drive';         // { email, name, root, photos, at } while connected
  const TOKEN_KEY = 'project-summary:drive-token';  // sessionStorage, so a reload of the tab keeps it
  const DELETES_KEY = 'project-summary:drive-deletes';
  // errors that stop the whole sync; any other error only skips the project it happened on
  const FATAL = ['offline', 'auth', 'cancelled', 'popup', 'denied', 'scope', 'account', 'gsi', 'quota', 'api-disabled'];
  const MESSAGES = {
    offline: 'เชื่อมต่ออินเทอร์เน็ตไม่ได้',
    auth: 'ต้องเข้าสู่ระบบ Google อีกครั้ง',
    cancelled: 'ยังไม่ได้เข้าสู่ระบบ Google',
    popup: 'เบราว์เซอร์บล็อกหน้าต่างเข้าสู่ระบบ Google — อนุญาตป๊อปอัปสำหรับเว็บนี้ แล้วลองอีกครั้ง',
    denied: 'ไม่ได้อนุญาตให้ระบบเข้าถึง Google Drive',
    scope: 'ต้องอนุญาตให้เข้าถึงไฟล์ใน Google Drive (ติ๊กช่องสิทธิ์ในหน้าต่างของ Google) จึงจะบันทึกได้',
    account: 'บัญชี Google ที่เลือกไม่ตรงกับบัญชีที่เชื่อมต่อไว้ — กด "ซิงก์ตอนนี้" แล้วเลือกบัญชีเดิม (หรือยกเลิกการเชื่อมต่อ แล้วเชื่อมต่อใหม่ด้วยบัญชีอื่น)',
    gsi: 'ยังโหลดระบบเข้าสู่ระบบ Google ไม่เสร็จ — ตรวจสอบอินเทอร์เน็ต แล้วลองอีกครั้ง',
    quota: 'พื้นที่ Google Drive เต็ม',
    'api-disabled': 'ยังไม่ได้เปิดใช้ Google Drive API ในโปรเจกต์ Google Cloud (ดู README)',
    format: 'ไฟล์โครงการใน Google Drive ไม่ถูกต้อง',
    http: 'Google Drive ตอบกลับผิดพลาด'
  };
  const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/svg+xml': '.svg' };

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  function fail(code, detail) { const e = new Error(detail || code); e.code = code; return e; }
  function readJSON(key, fallback) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v == null ? fallback : v; } catch (e) { return fallback; }
  }
  function writeJSON(key, v) {
    try { if (v == null) localStorage.removeItem(key); else localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* blocked */ }
  }
  const quote = v => String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const has = (k, v) => `appProperties has { key='${quote(k)}' and value='${quote(v)}' }`;
  const isEmbedded = s => s.length > INLINE_MAX && s.startsWith('data:');

  async function sha256(blob) {
    const buf = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
  }
  function blobToDataUrl(blob, type) {
    if (type && blob.type !== type) blob = new Blob([blob], { type });
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }
  // Rebuilds a JSON value with every string passed through fn (one at a time, in order).
  async function mapStrings(v, fn) {
    if (typeof v === 'string') return fn(v);
    if (Array.isArray(v)) { const out = []; for (const x of v) out.push(await mapStrings(x, fn)); return out; }
    if (v && typeof v === 'object') { const out = {}; for (const k of Object.keys(v)) out[k] = await mapStrings(v[k], fn); return out; }
    return v;
  }
  function fileName(rec) {
    const name = String(rec.name || 'โครงการ').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    const year = String(rec.year || '').trim();
    return `${name}${year ? ` (${year})` : ''}.json`;
  }

  /* host: { config, store: { meta(), get(id), update(id, fn) }, makeRecord(id, data), newId(),
   *         onStatus(status), onChange(event) }
   * store.update runs fn(current) inside one IndexedDB transaction; fn returns { put: record },
   * { del: true } or null to leave the record as it is. */
  function create(host) {
    const cfg = host.config || {};
    const reason = !cfg.clientId ? 'unconfigured'
      : location.protocol === 'file:' ? 'file'
      : !(window.isSecureContext && window.crypto && crypto.subtle && window.fetch) ? 'insecure' : null;
    let link = reason ? null : readJSON(LINK_KEY, null);
    let token = null;
    try {
      const t = JSON.parse(sessionStorage.getItem(TOKEN_KEY));
      if (t && t.value && t.exp > Date.now()) token = t;
    } catch (e) { /* no saved token */ }
    let client = null, gsiLoad = null, pending = null;
    let running = null, again = false;
    let status = { state: reason ? 'off' : !link ? 'unlinked' : 'needs-auth' };

    function setStatus(next) {
      status = Object.assign({ email: link ? link.email : '', at: link ? link.at : 0 }, next);
      host.onStatus(status);
    }
    function saveLink() { writeJSON(LINK_KEY, link); }

    // ------------------------------------------------------------ sign-in (Google Identity Services)
    function loadGsi() {
      if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
      if (!gsiLoad) {
        gsiLoad = new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = GSI_SRC; s.async = true;
          s.onload = resolve;
          s.onerror = () => { s.remove(); gsiLoad = null; reject(fail('gsi')); };
          document.head.appendChild(s);
        });
      }
      return gsiLoad;
    }
    function tokenClient() {
      const oauth = window.google && google.accounts && google.accounts.oauth2;
      if (!oauth) return null;
      if (!client) {
        client = oauth.initTokenClient({
          client_id: cfg.clientId,
          scope: SCOPE,
          callback: onToken,
          error_callback: err => onToken({ error: (err && err.type) || 'popup_error' })
        });
      }
      return client;
    }
    function onToken(resp) {
      const p = pending;
      pending = null;
      if (p) clearTimeout(p.timer);
      const e = !resp ? 'popup_error' : resp.error || (resp.access_token ? '' : 'no_token');
      const oauth = window.google && google.accounts && google.accounts.oauth2;
      const code = e ? (e === 'popup_closed' ? 'cancelled' : e === 'popup_failed_to_open' ? 'popup' : e === 'access_denied' ? 'denied' : 'auth')
        : oauth && oauth.hasGrantedAllScopes && !oauth.hasGrantedAllScopes(resp, SCOPE) ? 'scope' : '';
      if (code) { if (p) p.reject(fail(code, e)); return; }
      if (!p && !link) return; // answered after this device was disconnected: not wanted any more
      // renew a few minutes early so a long upload never starts on a token about to expire
      keepToken({ value: resp.access_token, exp: Date.now() + ((Number(resp.expires_in) || 3600) - 300) * 1000 });
      if (p) p.resolve(token.value);
      else background(); // a slow sign-in, answered after we had stopped waiting: sync with it now
    }
    // Opens Google's sign-in window. Must run synchronously inside a click or key press, or the
    // browser blocks the window; with an account already allowed it closes again by itself.
    function requestToken(prompt) {
      if (pending) {
        if (Date.now() - pending.at < 15000) return pending.promise;
        clearTimeout(pending.timer);
        pending.reject(fail('cancelled'));
        pending = null;
      }
      const c = tokenClient();
      if (!c) { loadGsi().catch(() => {}); return Promise.reject(fail('gsi')); }
      const p = { at: Date.now() };
      p.promise = new Promise((resolve, reject) => { p.resolve = resolve; p.reject = reject; });
      // the window may be closed without Google noticing; don't wait for it forever
      p.timer = setTimeout(() => { if (pending === p) onToken({ error: 'popup_closed' }); }, AUTH_TIMEOUT);
      pending = p;
      const opts = { prompt };
      if (link && link.email) opts.login_hint = link.email;
      c.requestAccessToken(opts);
      return p.promise;
    }
    const tokenValid = () => !!token && token.exp > Date.now();
    function keepToken(t) {
      token = t;
      try { sessionStorage.setItem(TOKEN_KEY, JSON.stringify(t)); } catch (e) { /* ignore */ }
    }
    function dropToken() {
      token = null;
      try { sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignore */ }
    }

    // ------------------------------------------------------------ Drive REST
    async function call(method, url, opt = {}) {
      if (!tokenValid()) throw fail('auth');
      const headers = Object.assign({ Authorization: 'Bearer ' + token.value }, opt.headers);
      let res;
      try { res = await fetch(url, { method, headers, body: opt.body }); }
      catch (e) { throw fail('offline', e.message); }
      if (res.ok) return opt.raw ? res : res.status === 204 ? null : res.json();
      let err = {};
      try { err = (await res.json()).error || {}; } catch (e) { /* not JSON */ }
      const why = `${(err.errors && err.errors[0] && err.errors[0].reason) || ''} ${err.status || ''} ${err.message || ''}`;
      const retries = opt.retries == null ? 2 : opt.retries;
      if (retries > 0 && (res.status >= 500 || res.status === 429 || /rateLimitExceeded/i.test(why))) {
        await sleep(1000 * (3 - retries) + Math.random() * 500);
        return call(method, url, Object.assign({}, opt, { retries: retries - 1 }));
      }
      if (res.status === 401) { dropToken(); throw fail('auth'); }
      if (res.status === 404) throw fail('notfound');
      if (/storageQuotaExceeded/i.test(why)) throw fail('quota');
      if (/accessNotConfigured|SERVICE_DISABLED|has not been used|is disabled/i.test(why)) throw fail('api-disabled');
      throw fail('http', `${res.status} ${err.message || ''}`.trim());
    }
    const sendJSON = (method, url, body) =>
      call(method, url, { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json; charset=UTF-8' } });
    const trash = id => sendJSON('PATCH', `${API}/files/${encodeURIComponent(id)}?fields=id`, { trashed: true });
    const media = id => call('GET', `${API}/files/${encodeURIComponent(id)}?alt=media`, { raw: true });

    async function list(q, fields) {
      const out = [];
      let page = '';
      do {
        const p = new URLSearchParams({ q, pageSize: '1000', spaces: 'drive', fields: `nextPageToken,files(${fields})` });
        if (page) p.set('pageToken', page);
        const r = await call('GET', `${API}/files?${p}`);
        out.push(...(r.files || []));
        page = r.nextPageToken || '';
      } while (page);
      return out;
    }

    async function upload(meta, blob, fileId) {
      const target = fileId ? `${UPLOAD}/files/${encodeURIComponent(fileId)}` : `${UPLOAD}/files`;
      const method = fileId ? 'PATCH' : 'POST';
      const type = blob.type || 'application/octet-stream';
      if (blob.size >= RESUMABLE_MIN) {
        const start = await call(method, `${target}?uploadType=resumable&fields=id`, {
          raw: true, body: JSON.stringify(meta),
          headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': type }
        });
        const session = start.headers.get('Location');
        if (session) return call('PUT', session, { body: blob, headers: { 'Content-Type': type }, retries: 0 });
        // the session address was not readable: fall through to a single multipart request
      }
      const b = 'part' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      const body = new Blob([
        `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${type}\r\n\r\n`,
        blob, `\r\n--${b}--\r\n`
      ]);
      return call(method, `${target}?uploadType=multipart&fields=id`, { body, headers: { 'Content-Type': `multipart/related; boundary=${b}` } });
    }

    // The oldest live folder of a kind (two devices may each have created one at the same moment).
    async function findFolder(kind) {
      return (await list(`${has('role', kind)} and mimeType='${FOLDER}' and trashed=false`, 'id,createdTime'))
        .sort((a, b) => (a.createdTime < b.createdTime ? -1 : 1))[0] || null;
    }
    // The app's folder (and its photo subfolder), created on first use. The id is remembered,
    // since a just-created folder can take a moment to show up in searches.
    async function folder(kind, run) {
      if (run.folders[kind]) return run.folders[kind];
      const known = link && link[kind];
      if (known) {
        try {
          const f = await call('GET', `${API}/files/${encodeURIComponent(known)}?fields=id,trashed`);
          if (!f.trashed) return (run.folders[kind] = f.id);
        } catch (e) { if (e.code !== 'notfound') throw e; }
      }
      const parent = kind === 'photos' ? await folder('root', run) : null;
      const found = await findFolder(kind);
      const id = found ? found.id : (await sendJSON('POST', `${API}/files?fields=id`, Object.assign(
        { name: FOLDER_NAMES[kind], mimeType: FOLDER, appProperties: { role: kind } }, parent ? { parents: [parent] } : {}))).id;
      if (link) { link[kind] = id; saveLink(); }
      return (run.folders[kind] = id);
    }

    // ------------------------------------------------------------ one project
    // Uploads a record: photos (data: URLs) become separate files, the project file refers to them.
    async function push(rec, remoteId, run) {
      const before = new Map();
      (await list(`${has('role', 'photo')} and ${has('pid', rec.id)} and trashed=false`, 'id,createdTime,appProperties'))
        .forEach(f => before.set((f.appProperties || {}).hash, f));
      const photos = {};
      const data = await mapStrings(rec.data, async s => {
        if (!isEmbedded(s)) return s;
        const blob = await (await fetch(s)).blob();
        const hash = await sha256(blob);
        if (!photos[hash]) {
          const have = before.get(hash);
          const id = have ? have.id : (await upload({
            name: hash.slice(0, 16) + (EXT[blob.type] || ''), mimeType: blob.type || 'application/octet-stream',
            parents: [await folder('photos', run)], appProperties: { role: 'photo', pid: rec.id, hash }
          }, blob)).id;
          photos[hash] = { id, type: blob.type };
        }
        return REF + hash;
      });
      const body = new Blob([JSON.stringify({ format: FORMAT, version: 1, id: rec.id, name: rec.name, updatedAt: rec.updatedAt, data, photos })],
        { type: 'application/json' });
      const meta = { name: fileName(rec), appProperties: { role: 'project', pid: rec.id, updatedAt: String(rec.updatedAt) } };
      let saved = null;
      if (remoteId) {
        try { saved = await upload(meta, body, remoteId); } catch (e) { if (e.code !== 'notfound') throw e; }
      }
      if (!saved) saved = await upload(Object.assign(meta, { mimeType: 'application/json', parents: [await folder('root', run)] }), body);
      // photos this project no longer uses (recent ones may belong to an upload still running elsewhere)
      for (const [hash, f] of before) {
        if (!photos[hash] && Date.now() - Date.parse(f.createdTime) > PHOTO_GRACE) await trash(f.id).catch(() => {});
      }
      return saved.id;
    }

    async function photo(hash, ref) {
      if (ref && ref.id) {
        try { return await blobToDataUrl(await (await media(ref.id)).blob(), ref.type); }
        catch (e) { if (e.code !== 'notfound') throw e; }
      }
      const f = (await list(`${has('role', 'photo')} and ${has('hash', hash)} and trashed=false`, 'id,mimeType'))[0];
      return f ? blobToDataUrl(await (await media(f.id)).blob(), f.mimeType) : null;
    }

    // Downloads a project file and puts its photos back in as data: URLs.
    async function pull(remote) {
      const file = await (await media(remote.id)).json().catch(() => null);
      if (!file || file.format !== FORMAT || !file.data || typeof file.data !== 'object') throw fail('format');
      const got = {};
      let missing = 0;
      const data = await mapStrings(file.data, async s => {
        const m = REF_RE.exec(s);
        if (!m) return s;
        if (!(m[1] in got)) got[m[1]] = await photo(m[1], file.photos && file.photos[m[1]]);
        if (got[m[1]] == null) { missing++; return ''; }
        return got[m[1]];
      });
      // a photo that no longer exists in Drive is left out rather than shown as a broken image
      if (Array.isArray(data.photos)) data.photos = data.photos.filter(p => !(p && p.src === ''));
      return { data, missing };
    }

    // Notes which Drive file and version a record matches, unless it was saved again meanwhile.
    function mark(rec, id) {
      return host.store.update(rec.id, cur => (cur
        ? { put: Object.assign({}, cur, { driveId: id }, cur.updatedAt === rec.updatedAt ? { driveAt: rec.updatedAt } : {}) }
        : null));
    }
    async function send(rec, remoteId, run) {
      const full = await host.store.get(rec.id);
      if (!full || full.updatedAt !== rec.updatedAt) { again = true; return; } // saved again: next round
      await mark(rec, await push(full, remoteId, run));
      run.up++;
    }
    async function receive(remote, rec, run, got) {
      const { data, missing } = got || await pull(remote);
      const next = Object.assign(host.makeRecord(remote.pid, data), { updatedAt: remote.at, driveAt: remote.at, driveId: remote.id });
      // saved or deleted on this device while downloading: leave it for the next round
      const done = await host.store.update(remote.pid, cur => ((rec ? cur && cur.updatedAt === rec.updatedAt : !cur) ? { put: next } : null));
      if (!done) { again = true; return; }
      run.down++;
      run.missing += missing;
      host.onChange({ type: 'updated', rec: next, missing });
    }
    async function removeLocal(rec, run) {
      const done = await host.store.update(rec.id, cur => (cur && cur.updatedAt === rec.updatedAt ? { del: true } : null));
      if (!done) return;
      run.removed++;
      host.onChange({ type: 'deleted', pid: rec.id, name: rec.name });
    }
    // Changed here and in Drive since the last sync: the newer version stays, the other becomes a copy.
    // Drive's version is downloaded before anything on this device changes.
    async function keepBoth(rec, remote, run) {
      const mine = await host.store.get(rec.id);
      if (!mine || mine.updatedAt !== rec.updatedAt) { again = true; return; } // saved again: next round
      const theirs = await pull(remote);
      const mineWins = rec.updatedAt > remote.at;
      const data = mineWins ? theirs.data : mine.data;
      const label = mineWins ? 'ฉบับที่แก้ไขในอีกเครื่อง' : 'ฉบับที่แก้ไขในเครื่องนี้';
      data.project = `${String(data.project || '').trim() || 'โครงการไม่มีชื่อ'} (${label})`;
      const copy = host.makeRecord(host.newId(), data);
      await host.store.update(copy.id, () => ({ put: copy }));
      run.copies.push(copy.name);
      host.onChange({ type: 'copied', rec: copy, of: rec.id });
      if (mineWins) {
        // Drive's version lives on in the copy, so this record now counts as based on it: if the
        // upload below fails, the next sync uploads again instead of making a second copy
        await host.store.update(rec.id, cur => (cur ? { put: Object.assign({}, cur, { driveId: remote.id, driveAt: remote.at }) } : null));
        run.missing += theirs.missing;
        await send(rec, remote.id, run);
      } else {
        await receive(remote, rec, run, theirs);
      }
      await send(copy, null, run);
    }
    // A record the listing did not show: a just-uploaded file can take a moment to appear in searches.
    async function lookup(rec) {
      try {
        const f = await call('GET', `${API}/files/${encodeURIComponent(rec.driveId)}?fields=id,trashed,explicitlyTrashed,appProperties`);
        const a = f.appProperties || {};
        if (a.pid !== rec.id) return null;
        const item = { id: f.id, pid: a.pid, at: Number(a.updatedAt) || 0 };
        return !f.trashed ? { live: item } : f.explicitlyTrashed ? { gone: item } : null;
      } catch (e) { if (e.code === 'notfound') return null; throw e; }
    }

    // ------------------------------------------------------------ sync
    const queuedDeletes = () => readJSON(DELETES_KEY, []);
    // Google's window lets the user pick any account: a new sign-in syncs only if it is the linked one.
    async function checkAccount() {
      if (!token || token.checked || !link || !link.email) return;
      const u = (await call('GET', `${API}/about?fields=user(emailAddress)`)).user || {};
      if (u.emailAddress && u.emailAddress.toLowerCase() !== link.email.toLowerCase()) { dropToken(); throw fail('account'); }
      keepToken(Object.assign({}, token, { checked: true }));
    }
    async function runSync() {
      await checkAccount();
      const run = { folders: {}, up: 0, down: 0, removed: 0, missing: 0, copies: [], failed: [] };
      // 1. projects deleted on this device: their project file and photos go to Drive's trash
      for (const pid of queuedDeletes()) {
        for (const f of await list(`${has('pid', pid)} and trashed=false`, 'id')) await trash(f.id);
        writeJSON(DELETES_KEY, queuedDeletes().filter(x => x !== pid));
      }
      // 2. what Drive has
      const live = new Map(), gone = new Map(), extra = [];
      for (const f of await list(has('role', 'project'), 'id,trashed,explicitlyTrashed,appProperties')) {
        const a = f.appProperties || {};
        if (!a.pid) continue;
        const item = { id: f.id, pid: a.pid, at: Number(a.updatedAt) || 0 };
        if (!f.trashed) {
          const cur = live.get(item.pid);
          if (cur && cur.at >= item.at) extra.push(item);
          else { if (cur) extra.push(cur); live.set(item.pid, item); }
        } else if (f.explicitlyTrashed) {
          // only files trashed one by one count as deleted projects (not a whole trashed folder)
          const cur = gone.get(item.pid);
          if (!cur || item.at > cur.at) gone.set(item.pid, item);
        }
      }
      // 3. compare with this device
      const local = new Map((await host.store.meta()).map(r => [r.id, r]));
      const pids = [...new Set([...local.keys(), ...live.keys()])];
      let n = 0;
      for (const pid of pids) {
        setStatus({ state: 'syncing', done: ++n, total: pids.length });
        if (queuedDeletes().includes(pid)) continue;
        const rec = local.get(pid);
        let remote = live.get(pid);
        try {
          if (rec && !remote && !gone.has(pid) && rec.driveId) {
            const found = await lookup(rec);
            if (found && found.live) remote = found.live;
            else if (found && found.gone) gone.set(pid, found.gone);
          }
          if (rec && remote) {
            const base = rec.driveAt; // the version both sides had at the last sync
            if (rec.updatedAt === remote.at) {
              if (rec.driveAt !== remote.at || rec.driveId !== remote.id) await mark(rec, remote.id);
            } else if (remote.at === base) await send(rec, remote.id, run);
            else if (rec.updatedAt === base) await receive(remote, rec, run);
            else await keepBoth(rec, remote, run);
          } else if (remote) {
            await receive(remote, null, run);
          } else {
            const g = gone.get(pid);
            // deleted elsewhere and not edited here since: delete here too; edited here: upload again
            if (g && (rec.updatedAt === rec.driveAt || rec.updatedAt <= g.at)) await removeLocal(rec, run);
            else await send(rec, null, run);
          }
        } catch (e) {
          if (FATAL.includes(e.code)) throw e;
          console.warn('Google Drive sync:', pid, e);
          run.failed.push((rec && rec.name) || pid);
        }
      }
      // the same project uploaded twice at once from two devices: keep the newest file
      for (const x of extra) await trash(x.id).catch(() => {});
      // a device that has only downloaded so far still links to the folder in Drive
      if (link && !link.root && live.size) {
        const root = await findFolder('root');
        if (root) { link.root = root.id; saveLink(); }
      }
      return run;
    }

    function runLocked() {
      if (running) { again = true; return running; }
      setStatus({ state: 'syncing', done: 0, total: 0 });
      running = (async () => {
        try {
          const total = { up: 0, down: 0, removed: 0, missing: 0, copies: [], failed: [] };
          let rounds = 0;
          do {
            again = false;
            const r = await runSync();
            ['up', 'down', 'removed', 'missing'].forEach(k => { total[k] += r[k]; });
            total.copies.push(...r.copies);
            total.failed = r.failed;
          } while (again && ++rounds < 3);
          if (link) { link.at = Date.now(); saveLink(); }
          setStatus({ state: 'ok', result: total });
          return total;
        } finally { running = null; }
      })();
      return running;
    }

    function report(err) {
      const code = err && err.code;
      if (code === 'cancelled' && pending) return null; // replaced by a newer sign-in window
      if (!FATAL.includes(code) && !MESSAGES[code]) console.error('Google Drive:', err);
      const message = MESSAGES[code] || `${MESSAGES.http}${err && err.message ? ` (${err.message})` : ''}`;
      setStatus({ state: link && ['auth', 'cancelled', 'account'].includes(code) ? 'needs-auth' : link ? 'error' : 'unlinked', message, code });
      return null;
    }

    /* Syncs now. Resolves to the result ({ up, down, removed, missing, copies, failed }) or null.
     * interactive: may open Google's sign-in window (only from a click or key press).
     * after: a promise to wait for first (the local save); if it resolves false nothing is synced. */
    function sync(opts = {}) {
      if (reason || !link) return Promise.resolve(null);
      let auth = null;
      if (!tokenValid()) {
        if (!opts.interactive) { setStatus({ state: 'needs-auth' }); return Promise.resolve(null); }
        auth = requestToken(''); // synchronously, while the click still counts as the user's action
        setStatus({ state: 'auth' });
      }
      return Promise.all([auth, opts.after]).then(([, saved]) => {
        if (opts.after && saved === false) { setStatus({ state: tokenValid() ? 'ok' : 'needs-auth' }); return null; }
        return runLocked();
      }).catch(report);
    }

    // First connection (from a click): choose the Google account, allow access, then sync.
    function connect() {
      if (reason) return Promise.resolve(null);
      const auth = requestToken('select_account');
      setStatus({ state: 'auth' });
      return auth.then(async () => {
        const u = (await call('GET', `${API}/about?fields=user(displayName,emailAddress)`)).user || {};
        const prev = readJSON(LINK_KEY, null);
        const same = !!prev && prev.email === u.emailAddress;
        if (!same) writeJSON(DELETES_KEY, null); // another account: its deletes are not this one's
        link = same ? prev : { email: u.emailAddress || '', name: u.displayName || '' };
        saveLink();
        keepToken(Object.assign({}, token, { checked: true }));
        return runLocked();
      }).catch(err => { if (!link) dropToken(); return report(err); });
    }

    // This device stops syncing. Access is not revoked, so other devices stay connected; the user
    // can remove the app's access in their Google Account settings.
    function disconnect() {
      dropToken();
      link = null;
      saveLink();
      writeJSON(DELETES_KEY, null);
      setStatus({ state: 'unlinked' });
    }

    // A project deleted on this device: move its files in Drive to the trash at the next sync.
    function forget(pid) {
      if (reason || !link) return;
      const q = queuedDeletes();
      if (!q.includes(pid)) { q.push(pid); writeJSON(DELETES_KEY, q); }
      background();
    }

    // A sync nobody clicked for (page load, back on the tab, after a delete): never opens a window.
    function background() {
      return sync().then(r => { if (r) host.onChange({ type: 'synced', result: r }); return r; });
    }

    // Google's sign-in script must be loaded before the click that opens its window: at start when
    // connected, otherwise once the saved-projects dialog (with the connect button) opens.
    function prepare() {
      if (!reason) loadGsi().catch(() => {});
    }

    function start() {
      if (reason) { setStatus({ state: 'off', reason }); return; }
      if (link) prepare();
      // back on the tab (e.g. after working on another device): fetch what changed
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && link && tokenValid() && !running && Date.now() - (link.at || 0) > 60000) background();
      });
      if (!link) setStatus({ state: 'unlinked' });
      else if (tokenValid()) background();
      else setStatus({ state: 'needs-auth' });
    }

    return {
      get reason() { return reason; },
      get linked() { return !reason && !!link; },
      get email() { return link ? link.email : ''; },
      get status() { return status; },
      get folderUrl() { return link && link.root ? `https://drive.google.com/drive/folders/${encodeURIComponent(link.root)}` : ''; },
      isSynced: rec => !!rec.driveId && rec.driveAt === rec.updatedAt,
      start, prepare, connect, sync, forget, disconnect
    };
  }

  window.ProjectDrive = { create };
})();
