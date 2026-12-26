// Aula on Freenet: the server's JSON API (`api(url, method, body, token)`), answered from signed records in one contract per class.
// Identity = a local Ed25519 key (one click, backed up by the user), or a Viso (whoiam) persona that delegates a disposable key of this device.
// `store` is { get(id) -> state | null, push(id, delta, exists) } (net.ts on Freenet, a Map in tests). See contract/src/lib.rs for the rules.
import { hex, unhex, newSecret, isSecret, isKek, sha256, keysOf, boxKeysOf, sealBox, openBox, appTag, verifyProof } from './identity.js';

const enc = new TextEncoder();
const NA = 'Not available on Freenet yet';
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const str = v => (typeof v === 'string' ? v.trim() : '');
const csvCell = v => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralize spreadsheet formulas in user-chosen names/titles
  return '"' + s.replace(/"/g, '""') + '"';
};
const msg = (id, key, r) => `aula1|${id}|${key}|${r.by}|${r.updated_at}|${r.deleted}|${r.data}`; // must match record_msg in the contract
const J = r => { try { return JSON.parse(r.data); } catch { return {}; } };
const rid = () => hex(crypto.getRandomValues(new Uint8Array(8)));
const VISO_KEY = 'GzHy3jnEtj26EoGqMsBpoawcY378hK9kp91rTcNYiAac'; // the official Viso web contract
const PROOF_MAX_AGE_MS = 10 * 60 * 1000;

// same checks as the server's postFields; duplicated because server.js cannot run in a browser
function postFields(kind, b) {
  const title = str(b.title), body = str(b.body);
  if (kind === 'announcement' ? !body : !title) fail(kind === 'announcement' ? 'Text required' : 'Title required');
  const date = (v, label) => {
    if (v == null || v === '') return null;
    const d = new Date(v);
    return isNaN(d) ? fail('Invalid ' + label) : d.toISOString();
  };
  const points = b.points == null || b.points === '' ? null : Number(b.points);
  if (points != null && !(Number.isFinite(points) && points >= 0)) fail('Invalid points');
  return {
    title: title || null, body: body.slice(0, 20000), topic: str(b.topic).slice(0, 60) || null,
    due: kind === 'assignment' ? date(b.due, 'due date') : null, publish_at: date(b.publish_at, 'publish date'),
    points: kind === 'assignment' ? points : null,
  };
}

// Where the device key and session are kept when the node has no identity delegate (see `kv` below). A sandboxed iframe (Freenet web contracts)
// throws on merely reading localStorage: there they go to window.name, which survives a reload of the same frame but not a recreated one, and is
// readable by pages this tab visits later; log out and "forget" clear it.
function browserStorage() {
  try { localStorage.getItem('aula-probe'); return localStorage; } catch { /* sandboxed */ }
  if (typeof window === 'undefined') return null;
  const read = () => { try { const j = JSON.parse(window.name); return j?.__aula__ ? j.data : {}; } catch { return {}; } };
  const write = d => { window.name = JSON.stringify({ __aula__: true, data: d }); };
  return { getItem: k => read()[k] ?? null, setItem: (k, v) => write({ ...read(), [k]: v }), removeItem: k => { const d = read(); delete d[k]; write(d); } };
}

export function createApi(store, { storage = browserStorage(), onChange = () => {}, refreshMs = 60000, app, viso = VISO_KEY, kv } = {}) {
  const mem = new Map();
  const fallback = storage ?? { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: k => mem.delete(k) };
  let disk = fallback;
  const get = (k, d) => { try { return JSON.parse(disk.getItem(k)) ?? d; } catch { return d; } };
  const set = (k, v) => { try { disk.setItem(k, JSON.stringify(v)); } catch {} };
  const del = k => { try { disk.removeItem(k); } catch {} };
  const cache = new Map(), gradeCache = new Map(), checked = new Map(), misses = new Map(), inFlight = new Map();
  const clearCache = () => { cache.clear(); gradeCache.clear(); checked.clear(); misses.clear(); inFlight.clear(); };
  let S = null; // { sk, dev, box, pk, cert, tag, name, index }

  // `kv` resolves to { get(key) -> string | null, put(key, value) } kept by the node (the identity delegate): it survives reloads and the
  // Viso round trip even where the page has no storage. Everything the page keeps is one JSON value there (a delegate call is slow and they
  // go one at a time, and the page may reload on every click), remembered here at once and sent in the background; flush() waits for it.
  const STATE = 'aula-state';
  const FIXED = ['aula-key', 'aula-session', 'aula-profile', 'aula-pending', 'aula-locked']; // the first delegate version kept one entry each
  const kvMem = new Map(), puts = new Set();
  let kvd = null, lost = null;
  const send = value => {
    const p = kvd.put(STATE, value).catch(e => { lost = e; });
    puts.add(p);
    p.then(() => puts.delete(p));
  };
  const save = () => send(JSON.stringify(Object.fromEntries(kvMem)));
  const flush = async () => {
    await Promise.all([...puts]);
    if (lost) { const e = lost; lost = null; throw e; }
  };
  async function useKv(k) {
    kvd = k;
    try {
      // a read that fails must not look like "nothing saved": the next write would replace the saved key
      const blob = await k.get(STATE);
      const data = blob ? JSON.parse(blob) : {};
      if (!blob) for (const key of FIXED) { const v = (await k.get(key)) || fallback.getItem(key); if (v) data[key] = v; } // an earlier version, or the tab
      for (const [key, v] of Object.entries(data)) kvMem.set(key, v);
      if (!blob && kvMem.size) { save(); await flush(); FIXED.forEach(key => { try { fallback.removeItem(key); } catch {} }); }
    } catch (e) { kvd = null; kvMem.clear(); throw e; }
    disk = {
      getItem: key => kvMem.get(key) ?? null,
      setItem: (key, v) => { if (kvMem.get(key) !== v) { kvMem.set(key, v); save(); } },
      removeItem: key => { if (kvMem.delete(key)) save(); },
    };
  }
  const ready = (async () => {
    if (!kv) return;
    try { const k = await kv(); if (k) await useKv(k); } catch (e) { console.warn('identity delegate unavailable, keeping the key in this tab only:', e); }
  })();

  // the app's own address: delegations and class addresses are bound to its path
  const where = () => app ?? { origin: `${location.protocol}//${location.host}`, path: location.pathname.replace(/[^/]*$/, '') };
  const base = () => where().origin + where().path;

  async function start(sk, wait = true, discover = true) {
    if (!isSecret(sk)) fail('Unauthorized', 401);
    const [dev, box] = await Promise.all([keysOf(sk), boxKeysOf(sk)]), session = get('aula-session', null);
    if (session && session.cert.challenge.split('.')[1] !== dev.pk) fail('Unauthorized', 401); // the device key changed: sign in again
    const pk = session ? session.persona : dev.pk, idx = `aula-classes-${pk}`, name = get('aula-profile', {}).name;
    S = { sk, dev, box, pk, cert: session?.cert ?? null, tag: await appTag(where().path), name: name || pk.slice(0, 8), index: get(idx, []), save() { set(idx, this.index); } };
    if (!discover) return;
    // a teacher's classes have derived addresses, so a new device with the same key finds them again; students rejoin with the code.
    // Resuming a known identity does not wait for it: the saved list is enough, and what is new shows up when it is found.
    const mine = S, found = (async () => {
      let dirty = false;
      for (let i = 0; ; i++) {
        const id = await classId(i);
        const known = mine.index.includes(id);
        let ok = known;
        if (!ok) {
          try { ok = !!(await load(id)); } catch { break; }
        }
        if (!ok) break;
        if (!known) { mine.index.push(id); dirty = true; }
      }
      // a new device has no saved name: take the one already published in the classes
      if (!name) for (const id of mine.index) {
        const st = cache.get(id), n = id.slice(0, 64) === mine.pk ? J(st?.records['meta:class'] ?? { data: '{}' }).owner : J(st?.records['member:' + mine.pk] ?? { data: '{}' }).name;
        if (n) { mine.name = n; dirty = true; break; }
      }
      if (dirty) {
        mine.save();
        set('aula-profile', { name: mine.name });
      }
      return dirty;
    })();
    if (wait) await found;
    else found.then(dirty => dirty && onChange(), () => {});
  }
  const classId = async i => S.pk + hex((await sha256(unhex(S.sk), enc.encode('class'), enc.encode(String(i)))).slice(0, 16)) + S.tag;

  // what the sign-in screen drives; the secret returned is the token the UI keeps
  async function begin(sk, session, name, discover = true) {
    await ready;
    S = null;
    clearCache();
    set('aula-key', sk);
    session ? set('aula-session', session) : del('aula-session');
    if (str(name)) set('aula-profile', { name: str(name).slice(0, 100) });
    else del('aula-profile');
    del('aula-locked');
    await start(sk, true, discover);
    await persist();
    return sk;
  }
  const persist = () => flush().catch(e => fail(`Could not save this to the Freenet node (${e.message}). Try again.`));
  const identity = {
    /** The device key kept in this browser, unless the user logged out. */
    saved: () => (get('aula-locked', false) ? null : get('aula-key', null)),
    /** Whether there is a key to continue with (after a log out). */
    hasKey: () => !!get('aula-key', null),
    async resume() { // a page reload with a known identity: nothing to rewrite, nothing to wait for
      await ready;
      const sk = get('aula-key', '');
      if (get('aula-locked', false)) del('aula-locked');
      S = null;
      clearCache();
      await start(sk, false);
      await persist();
      return sk;
    },
    create: name => begin(newSecret(), null, name, false),
    async import(secret, name) {
      const sk = str(secret).replace(/\s/g, '').toLowerCase();
      if (!isSecret(sk)) fail('The key must be 64 hexadecimal characters.');
      return begin(sk, null, name);
    },
    /** The address to send the user to; Viso comes back to this page with ?pk=&challenge=&ts=&sig=. */
    async visoUrl(name) {
      const sk = newSecret(), challenge = `wd1.${(await keysOf(sk)).pk}.${newSecret().slice(0, 32)}`;
      await ready;
      set('aula-pending', { sk, challenge, name: str(name).slice(0, 100) });
      await persist(); // the page is about to leave: the node must have it before
      return `${where().origin}/v1/contract/web/${viso}/?connect=v1&challenge=${challenge}&return=${encodeURIComponent(base())}`;
    },
    /** Viso's callback: check it is the sign-in we started, fresh, and signed by the persona; then keep the delegation. */
    async finishViso(q) {
      await ready;
      if (q.get('viso') === 'denied' || q.get('whoiam') === 'denied') fail('You chose not to share a persona.');
      const pending = get('aula-pending', null);
      del('aula-pending'); // one use, whatever happens next
      const proof = { pk: q.get('pk') ?? '', challenge: q.get('challenge') ?? '', ts: Number(q.get('ts')), sig: q.get('sig') ?? '', base: base() };
      if (!pending) fail('No sign-in is in progress here: the page lost it while you were at Viso, or this address was already used. Start again.');
      if (proof.challenge !== pending.challenge) fail('This is not the sign-in started here. Start again.');
      if (!Number.isFinite(proof.ts) || Math.abs(Date.now() - proof.ts) > PROOF_MAX_AGE_MS) fail('The proof is too old or the clock is off. Start again.');
      if (!(await verifyProof(proof))) fail('The Viso signature does not verify.');
      const { pk, ...cert } = proof;
      return begin(pending.sk, { persona: pk, cert }, pending.name, false);
    },
    backup: () => get('aula-key', null),
    async forget() { await ready; const idx = S && `aula-classes-${S.pk}`; S = null; clearCache(); [...FIXED, idx].forEach(k => k && del(k)); await persist(); },
  };

  const newer = (a, b) => a.updated_at > b.updated_at || (a.updated_at === b.updated_at && a.sig > b.sig);
  function absorb(id, st) {
    const cur = cache.get(id) ?? { records: {} }, teacher = teacherOf(id);
    let changed = !cache.has(id);
    for (const [k, r] of Object.entries(st.records ?? {})) {
      const prev = cur.records[k];
      if (prev && k.startsWith('member:') && prev.by === teacher && prev.deleted && r.by !== teacher) continue;
      if (prev && k.startsWith('cmt:') && r.by !== prev.by && r.by !== teacher) continue;
      if (!prev || newer(r, prev)) { cur.records[k] = r; changed = true; }
    }
    cache.set(id, cur);
    return changed;
  }
  function fetchState(id) {
    let p = inFlight.get(id);
    if (!p) {
      p = store.get(id).finally(() => { if (inFlight.get(id) === p) inFlight.delete(id); });
      inFlight.set(id, p);
    }
    return p;
  }
  store.onUpdate?.(id => {
    checked.set(id, 0);
    if (cache.has(id)) fetchState(id).then(st => { checked.set(id, Date.now()); return st && absorb(id, st) && onChange(); }).catch(() => {});
  });
  // cached state at once, refreshed from the network in the background (at most every `refreshMs`, deduplicated in flight)
  async function load(id) {
    if (cache.has(id)) {
      if (!inFlight.has(id) && Date.now() - (checked.get(id) ?? 0) >= refreshMs) {
        checked.set(id, Date.now());
        fetchState(id).then(st => st && absorb(id, st) && onChange()).catch(() => {});
      }
      return cache.get(id);
    }
    if (misses.has(id)) {
      if (!inFlight.has(id) && Date.now() - misses.get(id) >= refreshMs) {
        misses.set(id, Date.now());
        fetchState(id).then(st => {
          if (!st) return;
          misses.delete(id);
          checked.set(id, Date.now());
          if (absorb(id, st)) onChange();
        }).catch(() => {});
      }
      return null;
    }
    try {
      const st = await fetchState(id);
      if (!st) { misses.set(id, Date.now()); return null; }
      misses.delete(id);
      checked.set(id, Date.now());
      absorb(id, st);
      return cache.get(id);
    } catch (e) {
      misses.set(id, Date.now());
      throw e;
    }
  }
  async function write(id, items) {
    const exists = cache.has(id), st = cache.get(id) ?? { records: {} }, delta = { records: {}, updated_at: 0 };
    for (const [key, data, deleted = false] of items) {
      const r = { data: JSON.stringify(data), updated_at: Math.max(Date.now(), (st.records[key]?.updated_at ?? 0) + 1), deleted, by: S.pk, sig: '', cert: S.cert };
      r.sig = await S.dev.sign(msg(id, key, r));
      delta.records[key] = r;
      delta.updated_at = Math.max(delta.updated_at, r.updated_at);
    }
    await store.push(id, delta, exists);
    absorb(id, delta);
  }

  const teacherOf = id => id.slice(0, 64);
  const live = (st, prefix) => Object.entries(st.records).filter(([k, r]) => k.startsWith(prefix) && !r.deleted);
  const roleOf = (id, st) => (S.pk === teacherOf(id) ? 'teacher' : st.records['member:' + S.pk]?.deleted === false ? 'student' : null);
  const metaOf = st => J(st.records['meta:class'] ?? { data: '{}' });
  async function need(id, want, write = false) {
    const st = await load(id), role = st && S.index.includes(id) ? roleOf(id, st) : null;
    if (!role) fail('Not found', 404);
    if (want && role !== want) fail('Teachers only', 403);
    if (write && metaOf(st).archived) fail('Class is archived', 409);
    return [st, role];
  }
  const nameOf = (id, st, pk) => (pk === teacherOf(id) ? metaOf(st).owner : J(st.records['member:' + pk] ?? { data: '{}' }).name) || pk.slice(0, 8);
  const visible = (p, role) => role === 'teacher' || !p.publish_at || p.publish_at <= new Date().toISOString();

  async function findPost(pid, write = false) {
    const pick = async () => {
      for (const id of S.index) {
        const rec = cache.get(id)?.records['post:' + pid];
        if (rec && !rec.deleted) {
          const [st, role] = await need(id);
          if (write && metaOf(st).archived) fail('Class is archived', 409);
          if (!visible(J(rec), role)) fail('Not found', 404);
          return { id, st, role, rec, p: { id: pid, ...J(rec) } };
        }
      }
      return null;
    };
    const hit = await pick();
    if (hit) return hit;
    await Promise.allSettled(S.index.map(load));
    return (await pick()) ?? fail('Not found', 404);
  }
  const gradeKey = (pid, pk) => `grade:${pid}:${pk}`;
  const gradeAad = (id, key) => `aula-grade-v1|${id}|${key}`;
  async function gradeOf(id, st, pid, pk, role) {
    const key = gradeKey(pid, pk), r = st.records[key];
    if (!r || r.deleted) return null;
    const ck = `${id}|${key}|${S.pk}|${r.updated_at}|${r.sig}`;
    let g = gradeCache.get(ck);
    if (g === undefined) {
      g = await openBox(S.box, J(r), gradeAad(id, key));
      gradeCache.set(ck, g ?? null);
    }
    if (!g || (role === 'student' && !g.returned)) return null;
    return { grade: g.grade ?? null, feedback: g.feedback ?? null, returned: g.returned ? 1 : 0 };
  }
  const recipientOf = (st, pk) => {
    const rec = J(st.records['member:' + pk] ?? { data: '{}' });
    const e = rec.epk;
    if (typeof e !== 'string' || !/^[0-9a-f]{64}$/i.test(e)) return null;
    return { epk: e.toLowerCase(), kek: isKek(rec.kek) ? rec.kek : null };
  };
  const selfRecipient = () => ({ epk: S.box.epk, kek: S.box.kek });
  const myMemberItems = (st, role) => {
    if (role !== 'student') return [];
    const cur = J(st.records['member:' + S.pk] ?? { data: '{}' });
    return cur.epk === S.box.epk && cur.kek === S.box.kek
      ? []
      : [['member:' + S.pk, { ...cur, name: cur.name || S.name, epk: S.box.epk, kek: S.box.kek }]];
  };
  const subOf = async (id, st, pid, pk, role) => {
    const r = st.records[`sub:${pid}:${pk}`];
    if (!r || r.deleted) return null;
    const g = await gradeOf(id, st, pid, pk, role);
    return { id: `${pid}:${pk}`, post_id: pid, user_id: pk, student: nameOf(id, st, pk), ...J(r),
      grade: g?.grade ?? null, feedback: g?.feedback ?? null, returned: g?.returned ?? 0, files: [], private: [] };
  };
  const commentsOf = (id, st, pid) => live(st, `cmt:${pid}:`)
    .map(([k, r]) => ({ id: k.split(':')[2], body: J(r).body, created_at: J(r).created_at, user_id: r.by, author: nameOf(id, st, r.by) }))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  const postRow = async (id, st, [k, r], role) => {
    const pid = k.slice(5), p = J(r);
    const s = role === 'student' && p.kind === 'assignment' ? await subOf(id, st, pid, S.pk, role) : null;
    const mine = role === 'student' && p.kind === 'assignment' ? (s ? { submitted_at: s.submitted_at ?? null, returned: s.returned, grade: s.returned ? s.grade : null } : null) : undefined;
    return { id: pid, ...p, audience: undefined, author: nameOf(id, st, r.by), comments: live(st, `cmt:${pid}:`).length, files: [], mine };
  };
  const classRow = async id => {
    let st = null;
    try { st = await load(id); } catch { st = cache.get(id) ?? null; }
    return st && roleOf(id, st) && { id, name: metaOf(st).name, section: metaOf(st).section ?? null, archived: metaOf(st).archived ? 1 : 0, role: roleOf(id, st) };
  };
  const publishName = async () => {
    for (const id of S.index) {
      const st = await load(id), role = st && roleOf(id, st);
      if (role === 'teacher') await write(id, [['meta:class', { ...metaOf(st), owner: S.name, epk: S.box.epk, kek: S.box.kek }]]);
      else if (role === 'student') await write(id, [['member:' + S.pk, { ...J(st.records['member:' + S.pk] ?? { data: '{}' }), name: S.name, epk: S.box.epk, kek: S.box.kek }]]);
    }
  };
  async function gradebook(id, st) {
    const posts = live(st, 'post:')
      .map(([k, r]) => ({ id: k.slice(5), ...J(r) }))
      .filter(p => p.kind === 'assignment' || p.kind === 'quiz')
      .sort((a, b) => (a.publish_at || a.created_at).localeCompare(b.publish_at || b.created_at))
      .map(({ id: pid, title, kind, points }) => ({ id: pid, title, kind, points }));
    const students = live(st, 'member:')
      .map(([k]) => ({ id: k.slice(7), name: nameOf(id, st, k.slice(7)) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const rows = await Promise.all(students.map(async stRow => ({
      id: stRow.id,
      name: stRow.name,
      cells: await Promise.all(posts.map(async p => {
        const sr = st.records[`sub:${p.id}:${stRow.id}`];
        const sub = sr && !sr.deleted ? J(sr) : null;
        const g = await gradeOf(id, st, p.id, stRow.id, 'teacher');
        return !sub && !g ? null : { submitted: !!sub?.submitted_at, grade: g?.grade ?? null, returned: !!g?.returned };
      })),
    })));
    return { posts, rows };
  }

  const routes = [];
  const route = (method, p, fn) => routes.push([method, new RegExp('^' + p.replace(/:\w+/g, '([^/]+)') + '$'), fn]);
  route('POST', '/logout', () => { S = null; clearCache(); set('aula-locked', true); }); // the key stays in this browser: "forget" removes it
  route('GET', '/me', () => ({ id: S.pk, name: S.name, username: S.pk.slice(0, 12) }));
  route('PUT', '/me', async ({ body }) => {
    const name = str(body.name);
    if (!name) fail('Name required');
    S.name = name;
    set('aula-profile', { name });
    await publishName();
  });
  route('POST', '/password', () => fail('There is no password on Freenet: your key is your identity'));
  route('GET', '/notifications', () => ({ unread: 0, items: [] }));
  route('POST', '/notifications/read', () => {});

  route('GET', '/classes', async () => (await Promise.all(S.index.map(classRow))).filter(Boolean).sort((a, b) => a.archived - b.archived || a.name.localeCompare(b.name)));
  route('POST', '/classes', async ({ body }) => {
    const name = str(body.name);
    if (!name) fail('Class name required');
    let i = 0;
    while (S.index.includes(await classId(i))) i++;
    const id = await classId(i);
    await write(id, [['meta:class', { name, section: str(body.section).slice(0, 100) || null, owner: S.name, epk: S.box.epk, kek: S.box.kek }]]);
    S.index.push(id);
    S.save();
    return { id, code: id };
  });
  route('POST', '/join', async ({ body }) => {
    const id = str(body.code).toLowerCase();
    if (!/^[0-9a-f]{112}$/.test(id)) fail('No class with that code', 404);
    cache.delete(id);
    checked.delete(id);
    misses.delete(id);
    inFlight.delete(id);
    const st = await load(id);
    if (!st) fail('No class with that code', 404);
    if (metaOf(st).archived) fail('Class is archived', 409);
    const m = st.records['member:' + S.pk];
    if (m && m.by === teacherOf(id) && m.deleted) fail('You were removed from this class', 403);
    const cur = roleOf(id, st) === 'student' ? J(m ?? { data: '{}' }) : null;
    if (id.slice(0, 64) !== S.pk && (!cur || cur.epk !== S.box.epk || cur.kek !== S.box.kek)) await write(id, [['member:' + S.pk, { ...(cur || {}), name: S.name, epk: S.box.epk, kek: S.box.kek }]]);
    if (!S.index.includes(id)) { S.index.push(id); S.save(); }
    return { id };
  });
  route('GET', '/classes/:id', async ({ params: [id] }) => {
    const [st, role] = await need(id), m = metaOf(st), teacher = role === 'teacher';
    const people = [{ id: teacherOf(id), name: m.owner || teacherOf(id).slice(0, 8), role: 'teacher' },
      ...live(st, 'member:').map(([k]) => ({ id: k.slice(7), name: nameOf(id, st, k.slice(7)), role: 'student' })).sort((a, b) => a.name.localeCompare(b.name))];
    const posts = (await Promise.all(live(st, 'post:').filter(([, r]) => visible(J(r), role)).map(e => postRow(id, st, e, role))))
      .sort((a, b) => (b.publish_at || b.created_at).localeCompare(a.publish_at || a.created_at));
    return { class: { id, name: m.name, section: m.section ?? null, archived: m.archived ? 1 : 0, owner: teacher, ...(teacher && { code: id }) }, role, people, posts, topics: [...new Set(posts.map(p => p.topic).filter(Boolean))] };
  });
  route('PATCH', '/classes/:id', async ({ params: [id], body }) => {
    const [st] = await need(id, 'teacher'), m = metaOf(st), name = 'name' in body ? str(body.name) : m.name;
    if (!name) fail('Class name required');
    await write(id, [['meta:class', { ...m, name, section: 'section' in body ? str(body.section).slice(0, 100) || null : m.section, archived: 'archived' in body ? !!body.archived : m.archived }]]);
  });
  route('DELETE', '/classes/:id', () => fail('A class cannot be deleted on Freenet: archive it instead'));
  route('DELETE', '/classes/:id/members/:uid', async ({ params: [id, uid] }) => {
    const [st, role] = await need(id);
    if (uid === teacherOf(id)) fail('The owner cannot leave; delete the class instead', 403);
    if (uid !== S.pk && role !== 'teacher') fail('Not allowed', 403);
    if (!st.records['member:' + uid] || st.records['member:' + uid].deleted) fail('Not found', 404);
    await write(id, [['member:' + uid, {}, true]]);
    if (uid === S.pk) { S.index = S.index.filter(x => x !== id); S.save(); }
  });

  route('GET', '/work', async () => {
    await Promise.allSettled(S.index.map(load));
    const groups = await Promise.all(S.index.map(async id => {
      const st = cache.get(id), role = st && roleOf(id, st);
      if (!role || metaOf(st).archived) return [];
      return Promise.all(live(st, 'post:').filter(([, r]) => J(r).kind === 'assignment' && visible(J(r), role)).map(async ([k, r]) => {
        const pid = k.slice(5), p = J(r), s = role === 'student' ? await subOf(id, st, pid, S.pk, role) : null;
        let to_return = 0;
        if (role === 'teacher') {
          const subs = live(st, `sub:${pid}:`).filter(([, x]) => J(x).submitted_at);
          const flags = await Promise.all(subs.map(([sk]) => gradeOf(id, st, pid, sk.split(':')[2], role)));
          to_return = flags.filter(g => !g?.returned).length;
        }
        return { id: pid, kind: p.kind, title: p.title, due: p.due, points: p.points, class_id: id, class_name: metaOf(st).name, role,
          submitted_at: s?.submitted_at ?? null, returned: s?.returned ?? 0, grade: s?.returned ? s.grade : null, to_return };
      }));
    }));
    return groups.flat().sort((a, b) => (a.due ? 0 : 1) - (b.due ? 0 : 1) || (a.due ?? '').localeCompare(b.due ?? ''));
  });

  route('POST', '/classes/:id/posts', async ({ params: [id], body }) => {
    await need(id, 'teacher', true);
    const kind = body.kind;
    if (kind === 'quiz') fail(NA);
    if (!['announcement', 'assignment', 'material'].includes(kind)) fail('Invalid post type');
    if (body.audience != null) fail(NA);
    const pid = rid();
    await write(id, [['post:' + pid, { kind, ...postFields(kind, body), created_at: new Date().toISOString() }]]);
    return { id: pid };
  });
  route('PATCH', '/posts/:id', async ({ params: [pid], body }) => {
    const { id, role, p } = await findPost(pid, true);
    if (role !== 'teacher') fail('Teachers only', 403);
    if ('audience' in body && body.audience != null) fail(NA);
    const { audience, ...old } = p;
    await write(id, [['post:' + pid, { ...old, ...postFields(p.kind, { ...old, ...body }), id: undefined }]]);
  });
  route('DELETE', '/posts/:id', async ({ params: [pid] }) => {
    const { id, role } = await findPost(pid, true);
    if (role !== 'teacher') fail('Teachers only', 403);
    await write(id, [['post:' + pid, {}, true]]);
  });
  route('GET', '/posts/:id', async ({ params: [pid] }) => {
    const { id, st, role, p } = await findPost(pid), out = { post: { ...p, author: nameOf(id, st, st.records['post:' + pid].by), audience: undefined }, role, files: [], comments: commentsOf(id, st, pid), quiz: null };
    if (role === 'teacher') {
      out.students = live(st, 'member:').map(([k]) => ({ id: k.slice(7), name: nameOf(id, st, k.slice(7)) })).sort((a, b) => a.name.localeCompare(b.name));
      out.submissions = (await Promise.all(out.students.map(s => subOf(id, st, pid, s.id, role)))).filter(s => s?.submitted_at);
    } else out.submission = await subOf(id, st, pid, S.pk, role);
    return out;
  });
  route('PUT', '/posts/:id/submission', async ({ params: [pid], body }) => {
    const { id, st, role, p } = await findPost(pid, true);
    if (p.kind !== 'assignment' || role !== 'student') fail('Only students can submit to assignments', 403);
    if ((await gradeOf(id, st, pid, S.pk, role))?.returned) fail('Already returned', 409);
    const old = body.keep_date ? J(st.records[`sub:${pid}:${S.pk}`] ?? { data: '{}' }).submitted_at : null;
    await write(id, [...myMemberItems(st, role), [`sub:${pid}:${S.pk}`, { text: str(body.text).slice(0, 20000), submitted_at: body.submit ? (old || new Date().toISOString()) : null }]]);
  });
  route('POST', '/posts/:id/comments', async ({ params: [pid], body }) => {
    const { id, st, role } = await findPost(pid, true), text = str(body.body);
    if (!text) fail('Text required');
    await write(id, [...myMemberItems(st, role), [`cmt:${pid}:${rid()}`, { body: text.slice(0, 5000), created_at: new Date().toISOString() }]]);
  });
  route('DELETE', '/comments/:id', async ({ params: [cid] }) => {
    await Promise.all(S.index.map(load));
    for (const id of S.index) {
      const hit = Object.entries(cache.get(id)?.records ?? {}).find(([k, r]) => k.startsWith('cmt:') && k.endsWith(':' + cid) && !r.deleted);
      if (!hit) continue;
      const [, role] = await need(id, undefined, true);
      if (hit[1].by !== S.pk && role !== 'teacher') fail('Not allowed', 403);
      return write(id, [[hit[0], {}, true]]);
    }
    fail('Not found', 404);
  });
  route('PUT', '/submissions/:id/grade', async ({ params: [sid], body }) => {
    const sep = sid.indexOf(':');
    if (sep <= 0) fail('Not found', 404);
    const pid = sid.slice(0, sep), pk = sid.slice(sep + 1);
    const { id, st, role, p } = await findPost(pid, true);
    if (role !== 'teacher') fail('Teachers only', 403);
    const sub = st.records[`sub:${pid}:${pk}`];
    if (p.kind !== 'assignment' || !sub || sub.deleted) fail('Not found', 404);
    const grade = body.grade == null || body.grade === '' ? null : Number(body.grade);
    if (grade !== null && !(Number.isFinite(grade) && grade >= 0 && (p.points == null || grade <= p.points))) fail('Invalid grade');
    const feedback = str(body.feedback).slice(0, 5000) || null, ret = body.return ? 1 : 0;
    const recipients = [selfRecipient()];
    if (ret) {
      const sRec = recipientOf(st, pk);
      if (!sRec) fail('This student must sign in again before grades can be returned to them');
      recipients.push(sRec);
    }
    const key = gradeKey(pid, pk);
    await write(id, [[key, await sealBox(recipients, { grade, feedback, returned: ret }, gradeAad(id, key))]]);
  });
  route('POST', '/posts/:id/return', async ({ params: [pid] }) => {
    const { id, st, role, p } = await findPost(pid, true);
    if (role !== 'teacher') fail('Teachers only', 403);
    if (p.kind !== 'assignment') fail('Not found', 404);
    const items = [];
    for (const [k, r] of live(st, `sub:${pid}:`)) {
      if (!J(r).submitted_at) continue;
      const pk = k.split(':')[2], g = await gradeOf(id, st, pid, pk, role);
      if (!g || g.grade === null || g.returned) continue;
      const sRec = recipientOf(st, pk);
      if (!sRec) fail('This student must sign in again before grades can be returned to them');
      const key = gradeKey(pid, pk);
      items.push([key, await sealBox([selfRecipient(), sRec], { grade: g.grade, feedback: g.feedback ?? null, returned: 1 }, gradeAad(id, key))]);
    }
    if (items.length) await write(id, items);
    return { returned: items.length };
  });
  route('GET', '/classes/:id/grades', async ({ params: [id] }) => {
    const [st] = await need(id, 'teacher');
    return gradebook(id, st);
  });
  route('GET', '/classes/:id/grades.csv', async ({ params: [id] }) => {
    const [st] = await need(id, 'teacher');
    const g = await gradebook(id, st);
    const lines = [['Student', ...g.posts.map(p => p.points != null ? `${p.title} (${p.points})` : p.title)],
      ...g.rows.map(r => [r.name, ...r.cells.map(c => !c ? '' : c.grade != null ? c.grade : c.submitted ? 'turned in' : '')])];
    return lines.map(l => l.map(csvCell).join(',')).join('\r\n') + '\r\n';
  });
  // private comments, quizzes, files and co-teachers need chunking or secret-sharing first
  for (const [m, p] of [['POST', '/posts/:id/private'], ['POST', '/posts/:id/quiz'],
    ['POST', '/classes/:id/members/:uid/reset'], ['POST', '/links'], ['POST', '/files']]) route(m, p, () => fail(NA));

  const api = async function (url, method = 'GET', body = {}, token = '') {
    await ready;
    if (!S && token) await start(token, false);
    if (!S) fail('Unauthorized', 401);
    for (const [m, re, fn] of routes) {
      const hit = m === method && re.exec(url.split('?')[0]);
      if (hit) return fn({ params: hit.slice(1).map(decodeURIComponent), body: body ?? {} });
    }
    return fail('Not found', 404);
  };
  api.id = identity;
  api.ready = ready;
  api.features = { quiz: false, files: false, links: false, grades: true, privateComments: false, audience: false, resetPassword: false, deleteClass: false, topics: false, inviteLinks: false };
  return api;
}
