// Adapter tests against an in-memory store. Contract rules are tested in contract/ (cargo test); signatures and delegations are verified here as the contract would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from './api.js';
import { boxKeysOf, connectMessage, hex, keysOf, openBox, sealBox, unhex, verifyProof } from './identity.js';

const APP = { origin: 'http://127.0.0.1:7509', path: '/v1/contract/web/AulaApp/' };
const subtle = crypto.subtle;
const verify = async (pk, sig, bytes) => subtle.verify('Ed25519', await subtle.importKey('raw', unhex(pk), 'Ed25519', false, ['verify']), unhex(sig), bytes);

function memoryStore() {
  const nets = new Map();
  return {
    nets,
    async get(id) { return nets.has(id) ? structuredClone(nets.get(id)) : null; },
    async push(id, delta, exists) {
      assert.equal(exists, nets.has(id), 'exists flag must match the network');
      const st = nets.get(id) ?? { records: {} };
      for (const [k, r] of Object.entries(delta.records)) {
        const m = new TextEncoder().encode(`aula1|${id}|${k}|${r.by}|${r.updated_at}|${r.deleted}|${r.data}`);
        if (!r.cert) assert.ok(await verify(r.by, r.sig, m), 'signature ' + k);
        else { // delegated: the persona signed the app key for this app, the app key signed the record
          assert.ok(await verifyProof({ pk: r.by, ...r.cert }), 'certificate ' + k);
          assert.equal(new URL(r.cert.base).pathname, APP.path);
          assert.ok(await verify(r.cert.challenge.split('.')[1], r.sig, m), 'app key signature ' + k);
        }
        if (!st.records[k] || r.updated_at > st.records[k].updated_at) st.records[k] = r;
      }
      nets.set(id, st);
    },
  };
}
const client = (store, extra = {}) => createApi(store, { storage: null, refreshMs: 0, app: APP, ...extra });
const settle = () => new Promise(r => setTimeout(r, 20)); // lets the background refresh land

/** What Viso does for a sign-in: the persona signs the challenge for the return address. */
async function viso(api, name, persona = crypto.getRandomValues(new Uint8Array(32))) {
  const url = new URL(await api.id.visoUrl(name)), challenge = url.searchParams.get('challenge'), ts = Date.now();
  const p = await keysOf(hex(persona));
  const base = decodeURIComponent(url.searchParams.get('return'));
  const priv = await subtle.importKey('pkcs8', unhex('302e020100300506032b657004220420' + hex(persona)), 'Ed25519', false, ['sign']);
  const proof = hex(new Uint8Array(await subtle.sign('Ed25519', priv, connectMessage(unhex(p.pk), base, challenge, ts))));
  return { url, query: new URLSearchParams({ pk: p.pk, challenge, ts: String(ts), sig: proof }), persona: p.pk };
}

test('class flow with local keys: create, join, post, submit, comment, remove', async () => {
  const store = memoryStore(), T = client(store), S = client(store);
  const tt = await T.id.create('Prof Rossi'), st = await S.id.create('Anna');
  const { id, code } = await T('/classes', 'POST', { name: 'Math', section: '3A' }, tt);
  assert.equal(id, code);
  assert.equal(id.length, 112);
  const hw = (await T(`/classes/${id}/posts`, 'POST', { kind: 'assignment', title: 'Homework 1', body: 'do it', due: '2030-01-01T10:00:00Z', points: 10 }, tt)).id;
  await T(`/classes/${id}/posts`, 'POST', { kind: 'announcement', body: 'Hello class' }, tt);

  await assert.rejects(S('/join', 'POST', { code: 'nope' }, st), /No class/);
  assert.deepEqual(await S('/join', 'POST', { code }, st), { id });
  await S('/join', 'POST', { code }, st); // idempotent

  const view = await S(`/classes/${id}`, 'GET', undefined, st);
  assert.equal(view.role, 'student');
  assert.equal(view.class.code, undefined, 'students do not see the code');
  assert.deepEqual(view.people.map(p => [p.name, p.role]), [['Prof Rossi', 'teacher'], ['Anna', 'student']]);
  assert.equal(view.posts.length, 2);
  assert.equal(view.posts.find(p => p.id === hw).mine, null);

  await assert.rejects(S(`/classes/${id}/posts`, 'POST', { kind: 'announcement', body: 'x' }, st), /Teachers only/);
  await S(`/posts/${hw}/submission`, 'PUT', { text: 'my answer', submit: true }, st);
  await S(`/posts/${hw}/comments`, 'POST', { body: 'is Q2 a typo?' }, st);

  await T(`/posts/${hw}`, 'GET', undefined, tt); // starts the refresh
  await settle();
  const tp = await T(`/posts/${hw}`, 'GET', undefined, tt);
  assert.equal(tp.submissions[0].text, 'my answer');
  assert.equal(tp.submissions[0].student, 'Anna');
  assert.equal(tp.comments[0].author, 'Anna');
  assert.equal((await T('/work', 'GET', undefined, tt))[0].to_return, 1);
  assert.equal((await S('/work', 'GET', undefined, st))[0].submitted_at !== null, true);

  await T(`/comments/${tp.comments[0].id}`, 'DELETE', undefined, tt);
  assert.equal((await T(`/posts/${hw}`, 'GET', undefined, tt)).comments.length, 0);

  await assert.rejects(T(`/submissions/x/grade`, 'PUT', {}, tt), /Not found/);
  await assert.rejects(T(`/posts/${hw}/private`, 'POST', {}, tt), /Freenet/);
  await assert.rejects(T(`/classes/${id}/posts`, 'POST', { kind: 'quiz', title: 'q' }, tt), /Freenet/);

  await T(`/classes/${id}/members/${(await S('/me', 'GET', undefined, st)).id}`, 'DELETE', undefined, tt);
  await S(`/classes/${id}`, 'GET', undefined, st);
  await settle();
  await assert.rejects(S(`/posts/${hw}/submission`, 'PUT', { text: 'late', submit: true }, st), /Not found/);
});

test('Viso teacher and Viso student: every record carries the delegation', async () => {
  const store = memoryStore(), T = client(store), S = client(store);
  const tv = await viso(T, 'Prof Viso');
  const tt = await T.id.finishViso(tv.query);
  assert.equal((await T('/me', 'GET', undefined, tt)).id, tv.persona, 'the persona is the identity, not the app key');
  const { id, code } = await T('/classes', 'POST', { name: 'Viso class' }, tt);
  assert.equal(id.slice(0, 64), tv.persona);
  const hw = (await T(`/classes/${id}/posts`, 'POST', { kind: 'assignment', title: 'HW' }, tt)).id;

  const sv = await viso(S, 'Anna Viso'), st = await S.id.finishViso(sv.query);
  await S('/join', 'POST', { code }, st);
  await S(`/posts/${hw}/submission`, 'PUT', { text: 'viso answer', submit: true }, st);
  assert.ok(Object.values(store.nets.get(id).records).every(r => r.cert), 'all records are delegated');
  await T(`/posts/${hw}`, 'GET', undefined, tt);
  await settle();
  assert.equal((await T(`/posts/${hw}`, 'GET', undefined, tt)).submissions[0].student, 'Anna Viso');
  assert.equal(await T.id.visoUrl('x') !== '', true);
});

test('a local-key student joins a Viso teacher and the other way round', async () => {
  const store = memoryStore(), T = client(store), S = client(store);
  const tt = await T.id.finishViso((await viso(T, 'Prof')).query);
  const { id, code } = await T('/classes', 'POST', { name: 'Mixed' }, tt);
  const st = await S.id.create('Local Anna');
  await S('/join', 'POST', { code }, st);
  await S(`/classes/${id}`, 'GET', undefined, st);
  const view = await T(`/classes/${id}`, 'GET', undefined, tt);
  await settle();
  assert.deepEqual((await T(`/classes/${id}`, 'GET', undefined, tt)).people.map(p => p.name), ['Prof', 'Local Anna']);
  assert.equal(view.role, 'teacher');
});

test('Viso callback is checked: unknown, replayed, old, forged and denied sign-ins fail', async () => {
  const store = memoryStore(), A = client(store);
  const ok = await viso(A, 'A');
  await assert.rejects(A.id.finishViso(new URLSearchParams({ ...Object.fromEntries(ok.query), challenge: 'wd1.zz.nonce' })), /not the sign-in started here/);
  const again = await viso(A, 'A'); // the failed attempt burned the pending sign-in
  await A.id.finishViso(again.query);
  await assert.rejects(A.id.finishViso(again.query), /No sign-in is in progress/, 'replay');
  const old = await viso(A, 'A');
  old.query.set('ts', String(Date.now() - 3600_000));
  await assert.rejects(A.id.finishViso(old.query), /too old/);
  const forged = await viso(A, 'A');
  forged.query.set('pk', (await keysOf('11'.repeat(32))).pk);
  await assert.rejects(A.id.finishViso(forged.query), /does not verify/);
  await viso(A, 'A');
  await assert.rejects(A.id.finishViso(new URLSearchParams({ viso: 'denied' })), /chose not to share/);
});

test('same key on a new device finds the teacher classes and the name again', async () => {
  const store = memoryStore(), A = client(store);
  const ta = await A.id.create('Prof Rossi');
  await A('/classes', 'POST', { name: 'One' }, ta);
  await A('/classes', 'POST', { name: 'Two' }, ta);
  const B = client(store); // fresh storage: nothing remembered
  const tb = await B.id.import(` ${ta.toUpperCase()}\n`);
  assert.deepEqual((await B('/classes', 'GET', undefined, tb)).map(c => c.name), ['One', 'Two']);
  assert.equal((await B('/me', 'GET', undefined, tb)).name, 'Prof Rossi');
  await assert.rejects(B.id.import('abc'), /64 hexadecimal/);
});

test('log out keeps the key for "continue", forget removes it', async () => {
  const A = client(memoryStore()), t = await A.id.create('Ada');
  assert.equal(A.id.saved(), t);
  await A('/logout', 'POST', {}, t);
  assert.equal(A.id.saved(), null);
  assert.equal(A.id.hasKey(), true);
  assert.equal(await A.id.resume(), t);
  assert.equal((await A('/me', 'GET', undefined, t)).name, 'Ada');
  await A.id.forget();
  assert.equal(A.id.hasKey(), false);
  await assert.rejects(A('/me'), /Unauthorized/);
});

test('sandboxed iframe: no localStorage and no window, the default storage does not throw', async () => {
  const store = memoryStore(), A = client(store);
  const t = await A.id.create('Prof Rossi');
  await A('/classes', 'POST', { name: 'One' }, t);
  const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new DOMException('sandboxed', 'SecurityError'); } });
  try {
    const B = createApi(store, { refreshMs: 0, app: APP }); // default storage must not throw
    assert.equal((await B('/classes', 'GET', undefined, await B.id.import(t))).length, 1);
  } finally { real ? Object.defineProperty(globalThis, 'localStorage', real) : delete globalThis.localStorage; }
});

// what net.ts hands to createApi: the node's store (identity delegate); `map` is the node's memory, so a "reload" is a new createApi on the same map
const fakeKv = (map = new Map(), { failPut = false } = {}) => async () => ({
  get: async k => map.get(k) ?? null,
  put: async (k, v) => { if (failPut) throw new Error('node said no'); map.set(k, v); },
});

test('node-kept store: the key, the session and a pending Viso sign-in survive reloads', async () => {
  const store = memoryStore(), node = new Map(), page = new Map(); // `page` = what the tab could keep (window.name)
  const tab = () => ({ getItem: k => page.get(k) ?? null, setItem: (k, v) => page.set(k, v), removeItem: k => page.delete(k) });
  const open = async () => { const a = client(store, { kv: fakeKv(node), storage: tab() }); await a.ready; return a; };
  const A = await open();
  const sk = await A.id.create('Ada');
  assert.equal(page.has('aula-key'), false, 'the secret is not left in the page');
  const B = await open(); // reload
  assert.equal(B.id.saved(), sk);
  assert.equal((await B('/me', 'GET', undefined, sk)).name, 'Ada');
  // the redirect to Viso loses the page: the pending sign-in has to come back from the node
  const v = await viso(B, 'Ada V');
  const C = await open();
  const token = await C.id.finishViso(v.query);
  assert.equal((await C('/me', 'GET', undefined, token)).id, v.persona);
  const D = await open();
  assert.equal(D.id.saved(), token);
  assert.equal((await D('/me', 'GET', undefined, token)).id, v.persona, 'the delegation is remembered');
  await D.id.forget();
  assert.equal((await open()).id.hasKey(), false);
});

test('node-kept store: a key written before the node answered is moved into it', async () => {
  const node = new Map(), old = new Map([['aula-key', JSON.stringify('ab'.repeat(32))]]);
  const A = client(memoryStore(), { kv: fakeKv(node), storage: { getItem: k => old.get(k) ?? null, setItem: (k, v) => old.set(k, v), removeItem: k => old.delete(k) } });
  await A.ready;
  assert.equal(A.id.saved(), 'ab'.repeat(32));
  assert.equal(JSON.parse(node.get('aula-state'))['aula-key'], JSON.stringify('ab'.repeat(32)));
  assert.equal(old.has('aula-key'), false);
});

test('node-kept store: a node that refuses writes fails loudly, a node without delegate falls back to the tab', async () => {
  const bad = client(memoryStore(), { kv: fakeKv(new Map(), { failPut: true }) });
  await bad.ready;
  await assert.rejects(bad.id.create('Ada'), /Could not save this to the Freenet node \(node said no\)/);
  const late = client(memoryStore(), { kv: async () => ({ get: async () => null, put: async (k, v) => { if (JSON.parse(v)['aula-pending']) throw new Error('full'); } }) }); // only the pending sign-in is refused
  await late.ready;
  await assert.rejects(late.id.visoUrl('Ada'), /Could not save this to the Freenet node/);
  const none = client(memoryStore(), { kv: async () => { throw new Error('no delegate support'); } });
  await none.ready;
  assert.equal(none.id.saved(), null);
  assert.equal(none.id.saved() === null && (await none.id.create('Ada')).length, 64);
});

test('node-kept store: a reload rewrites nothing, a failed read never overwrites the saved key, the first delegate layout is migrated', async () => {
  const store = memoryStore(), node = new Map(); let puts = 0;
  const counted = async () => { const k = await fakeKv(node)(); return { get: k.get, put: (key, v) => { puts++; return k.put(key, v); } }; };
  const A = client(store, { kv: counted }); await A.ready;
  const sk = await A.id.create('Ada');
  await A('/classes', 'POST', { name: 'One' }, sk);
  const before = puts, saved = node.get('aula-state');
  const B = client(store, { kv: counted }); await B.ready;
  assert.equal(await B.id.resume(), sk);
  assert.equal((await B('/classes', 'GET', undefined, sk)).length, 1);
  assert.equal(puts, before, 'resuming a known identity writes nothing');
  assert.equal(node.get('aula-state'), saved);
  // the node does not answer the read: its state must be left alone, the tab takes over
  const C = client(store, { kv: async () => ({ get: async () => { throw new Error('delegate timeout'); }, put: async () => { puts++; } }) });
  await C.ready;
  assert.equal(await C.id.create('Other'), C.id.backup());
  assert.equal(puts, before, 'nothing was written to a node whose state could not be read');
  // the first delegate version kept one entry per key
  const old = new Map([['aula-key', JSON.stringify('cd'.repeat(32))], ['aula-profile', JSON.stringify({ name: 'Old' })]]);
  const D = client(store, { kv: fakeKv(old) }); await D.ready;
  assert.equal(D.id.saved(), 'cd'.repeat(32));
  assert.equal(JSON.parse(old.get('aula-state'))['aula-key'], JSON.stringify('cd'.repeat(32)));
});

test('banned rejoin rejected, archived blocks comment delete, import clears old profile, and onUpdate pushes changes', async () => {
  const pushHandlers = [];
  const baseStore = memoryStore();
  const store = { ...baseStore, onUpdate(fn) { pushHandlers.push(fn); } };
  let changes = 0;
  const T = client(store, { onChange: () => { changes++; } });
  const S = client(store);
  const tt = await T.id.create('Prof'), st = await S.id.create('Bob');
  assert.equal(T.features.quiz, false);
  assert.equal(T.features.topics, false);
  const { id } = await T('/classes', 'POST', { name: 'Bio' }, tt);
  const pid = (await T(`/classes/${id}/posts`, 'POST', { kind: 'assignment', title: 'Lab', topic: 'Cells' }, tt)).id;
  assert.deepEqual((await T(`/classes/${id}`, 'GET', undefined, tt)).topics, ['Cells']); // the Classwork page needs the list
  await S('/join', 'POST', { code: id }, st);
  await T(`/classes/${id}`, 'GET', undefined, tt);
  await settle();
  // ban removes Bob permanently; he cannot rejoin
  const bobId = (await S('/me', 'GET', undefined, st)).id;
  await T(`/classes/${id}/members/${bobId}`, 'DELETE', undefined, tt);
  await assert.rejects(S('/join', 'POST', { code: id }, st), /removed/);
  // live push notification updates teacher's cache and fires onChange
  const S2 = client(store), st2 = await S2.id.create('Clara');
  await S2('/join', 'POST', { code: id }, st2);
  const beforeChanges = changes;
  for (const h of pushHandlers) h(id);
  await settle();
  assert.ok(changes > beforeChanges);
  assert.equal((await T(`/classes/${id}`, 'GET', undefined, tt)).people.some(p => p.name === 'Clara'), true);
  // archived class blocks DELETE /comments/:id
  await S2(`/posts/${pid}/comments`, 'POST', { body: 'hi' }, st2);
  await T(`/classes/${id}`, 'PATCH', { archived: true }, tt);
  const cmtId = (await T(`/posts/${pid}`, 'GET', undefined, tt)).comments[0].id;
  await assert.rejects(T(`/comments/${cmtId}`, 'DELETE', undefined, tt), /archived/);
  // importing another key without a name does not keep the previous identity's profile name
  const storage = (() => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: k => m.delete(k) }; })();
  const M = client(store, { storage });
  const first = await M.id.create('First Name');
  assert.equal((await M('/me', 'GET', undefined, first)).name, 'First Name');
  const third = await client(store).id.create('Third');
  const imported = await M.id.import(third, '');
  assert.notEqual((await M('/me', 'GET', undefined, imported)).name, 'First Name');
});

test('encrypted grades: draft hidden, return unlocks for student only, gradebook, CSV, lock, key import', async () => {
  const store = memoryStore(), T = client(store), S1 = client(store), S2 = client(store);
  assert.equal(T.features.grades, true);
  const tt = await T.id.create('Prof'), s1 = await S1.id.create('Anna'), s2 = await S2.id.create('=cmd');
  const { id, code } = await T('/classes', 'POST', { name: 'Physics' }, tt);
  const hw = (await T(`/classes/${id}/posts`, 'POST', { kind: 'assignment', title: 'Lab 1', points: 10 }, tt)).id;
  await S1('/join', 'POST', { code }, s1);
  await S2('/join', 'POST', { code }, s2);
  await S1(`/posts/${hw}/submission`, 'PUT', { text: 'Anna work', submit: true }, s1);
  await S2(`/posts/${hw}/submission`, 'PUT', { text: 'Other work', submit: true }, s2);

  await T(`/posts/${hw}`, 'GET', undefined, tt);
  await settle();
  const tp = await T(`/posts/${hw}`, 'GET', undefined, tt);
  const annSub = tp.submissions.find(x => x.student === 'Anna');
  const otherSub = tp.submissions.find(x => x.student === '=cmd');

  // validation & authorization
  await assert.rejects(S1(`/submissions/${annSub.id}/grade`, 'PUT', { grade: 8 }, s1), /Teachers only/);
  await assert.rejects(T(`/submissions/${annSub.id}/grade`, 'PUT', { grade: 11 }, tt), /Invalid grade/);
  await assert.rejects(T(`/submissions/${annSub.id}/grade`, 'PUT', { grade: -1 }, tt), /Invalid grade/);

  // draft grade: encrypted only for teacher
  await T(`/submissions/${annSub.id}/grade`, 'PUT', { grade: 9, feedback: 'secret draft note', return: false }, tt);
  const rawDraft = store.nets.get(id).records[`grade:${hw}:${annSub.user_id}`];
  assert.equal(rawDraft.data.includes('secret draft note'), false, 'grade payload is encrypted on the contract');
  const parsedDraft = JSON.parse(rawDraft.data);
  assert.equal(parsedDraft.v, 2, 'new grade boxes use hybrid X25519 + ML-KEM-768 v2');
  assert.ok(Object.values(parsedDraft.keys)[0].kct, 'teacher entry carries ML-KEM-768 ciphertext');
  assert.equal(await openBox(await boxKeysOf(s1), parsedDraft, `aula-grade-v1|${id}|grade:${hw}:${annSub.user_id}`), null, 'student cannot decrypt draft grade');

  await S1(`/posts/${hw}`, 'GET', undefined, s1);
  await settle();
  let mine = (await S1(`/posts/${hw}`, 'GET', undefined, s1)).submission;
  assert.deepEqual([mine.grade, mine.feedback, mine.returned], [null, null, 0]);
  await S1(`/posts/${hw}/submission`, 'PUT', { text: 'Anna work v2', submit: true }, s1); // still editable before return

  // grade second student as draft, then return all graded
  await T(`/submissions/${otherSub.id}/grade`, 'PUT', { grade: 7, feedback: 'ok' }, tt);
  assert.equal((await T('/work', 'GET', undefined, tt))[0].to_return, 2);
  assert.deepEqual(await T(`/posts/${hw}/return`, 'POST', {}, tt), { returned: 2 });
  assert.equal((await T('/work', 'GET', undefined, tt))[0].to_return, 0);

  // another student still cannot decrypt Anna's returned grade
  const rawReturned = store.nets.get(id).records[`grade:${hw}:${annSub.user_id}`];
  assert.equal(await openBox(await boxKeysOf(s2), JSON.parse(rawReturned.data), `aula-grade-v1|${id}|grade:${hw}:${annSub.user_id}`), null);

  // Anna sees her returned grade in post, class view, and /work, and cannot edit submission anymore
  await S1(`/posts/${hw}`, 'GET', undefined, s1);
  await settle();
  mine = (await S1(`/posts/${hw}`, 'GET', undefined, s1)).submission;
  assert.deepEqual([mine.grade, mine.feedback, mine.returned], [9, 'secret draft note', 1]);
  assert.equal((await S1(`/classes/${id}`, 'GET', undefined, s1)).posts[0].mine.grade, 9);
  assert.equal((await S1('/work', 'GET', undefined, s1))[0].grade, 9);
  await assert.rejects(S1(`/posts/${hw}/submission`, 'PUT', { text: 'tamper', submit: true }, s1), /Already returned/);

  // gradebook & CSV formula neutralization (teacher only)
  await assert.rejects(S1(`/classes/${id}/grades`, 'GET', undefined, s1), /Teachers only/);
  const book = await T(`/classes/${id}/grades`, 'GET', undefined, tt);
  assert.equal(book.posts.length, 1);
  assert.equal(book.rows.find(r => r.name === 'Anna').cells[0].grade, 9);
  const csv = await T(`/classes/${id}/grades.csv`, 'GET', undefined, tt);
  assert.match(csv, /^"Student","Lab 1 \(10\)"/);
  assert.match(csv, /"'=cmd","7"/);

  // teacher importing the key on a fresh device can decrypt grades
  const T2 = client(store);
  const tt2 = await T2.id.import(tt);
  const book2 = await T2(`/classes/${id}/grades`, 'GET', undefined, tt2);
  assert.equal(book2.rows.find(r => r.name === 'Anna').cells[0].grade, 9);
});

test('Viso teacher and Viso student can grade and return encrypted grades', async () => {
  const store = memoryStore(), T = client(store), S = client(store);
  const tt = await T.id.finishViso((await viso(T, 'Prof V')).query);
  const st = await S.id.finishViso((await viso(S, 'Stud V')).query);
  const { id, code } = await T('/classes', 'POST', { name: 'Viso Grades' }, tt);
  const hw = (await T(`/classes/${id}/posts`, 'POST', { kind: 'assignment', title: 'Essay', points: 20 }, tt)).id;
  await S('/join', 'POST', { code }, st);
  await S(`/posts/${hw}/submission`, 'PUT', { text: 'My essay', submit: true }, st);
  await T(`/posts/${hw}`, 'GET', undefined, tt);
  await settle();
  const sid = (await T(`/posts/${hw}`, 'GET', undefined, tt)).submissions[0].id;
  await T(`/submissions/${sid}/grade`, 'PUT', { grade: 18, feedback: 'well done', return: true }, tt);
  await S(`/posts/${hw}`, 'GET', undefined, st);
  await settle();
  const mine = (await S(`/posts/${hw}`, 'GET', undefined, st)).submission;
  assert.deepEqual([mine.grade, mine.feedback, mine.returned], [18, 'well done', 1]);
});

test('in-flight deduplication and timeout resilience for classes, work, and cached posts', async () => {
  const base = memoryStore(), T = client(base);
  const tt = await T.id.create('Prof');
  const c1 = (await T('/classes', 'POST', { name: 'Healthy' }, tt)).id;
  const c2 = (await T('/classes', 'POST', { name: 'Broken' }, tt)).id;
  const p1 = (await T(`/classes/${c1}/posts`, 'POST', { kind: 'assignment', title: 'A1' }, tt)).id;

  const S = client(base), st = await S.id.create('Stud');
  await S('/join', 'POST', { code: c1 }, st);
  await S('/join', 'POST', { code: c2 }, st);

  // fresh student client with saved index + counting/fault-injecting store
  const storeMem = new Map([[`aula-classes-${(await S('/me', 'GET', undefined, st)).id}`, JSON.stringify([c1, c2])]]);
  const storage = { getItem: k => storeMem.get(k) ?? null, setItem: (k, v) => storeMem.set(k, v), removeItem: k => storeMem.delete(k) };
  const gets = new Map();
  let failC2 = false;
  const countedStore = {
    async get(id) {
      gets.set(id, (gets.get(id) ?? 0) + 1);
      if (failC2 && id === c2) throw new Error('Freenet request timeout');
      await new Promise(r => setTimeout(r, 15));
      return base.get(id);
    },
    push: base.push.bind(base),
  };

  // concurrent requests on a cold cache coalesce into one store.get per class
  const S2 = createApi(countedStore, { storage, refreshMs: 60000, app: APP });
  await Promise.all([S2('/classes', 'GET', undefined, st), S2('/work', 'GET', undefined, st), S2(`/classes/${c1}`, 'GET', undefined, st)]);
  assert.equal(gets.get(c1), 1, 'concurrent loads share one in-flight request');
  assert.equal(gets.get(c2), 1);

  // if c2 times out on a fresh client, c1 still loads in /classes, /work, and /posts/:id
  failC2 = true;
  gets.clear();
  const S3 = createApi(countedStore, { storage, refreshMs: 60000, app: APP });
  const classes = await S3('/classes', 'GET', undefined, st);
  assert.deepEqual(classes.map(c => c.id), [c1]);
  const work = await S3('/work', 'GET', undefined, st);
  assert.deepEqual(work.map(w => w.id), [p1]);
  assert.equal((await S3('/classes', 'GET', undefined, st)).map(c => c.id)[0], c1);
  assert.equal(gets.get(c2), 1, 'timed-out class is negative-cached and not retried on every navigation');
  // c1 is already cached with p1, so opening p1 does not wait on or retry c2
  assert.equal((await S3(`/posts/${p1}`, 'GET', undefined, st)).post.id, p1);
  assert.equal(gets.get(c2), 1);
});

test('sealBox / openBox supports hybrid ML-KEM-768 v2, legacy v1, and mixed recipients', async () => {
  const a = await boxKeysOf('11'.repeat(32));
  const b = await boxKeysOf('22'.repeat(32));
  const c = await boxKeysOf('33'.repeat(32));
  assert.equal((await boxKeysOf('11'.repeat(32))).kek, a.kek, 'ML-KEM-768 key derivation is deterministic');

  // v2 hybrid
  const v2 = await sealBox([{ epk: a.epk, kek: a.kek }, { epk: b.epk, kek: b.kek }], { grade: 10 }, 'aad-1');
  assert.equal(v2.v, 2);
  assert.deepEqual(await openBox(a, v2, 'aad-1'), { grade: 10 });
  assert.deepEqual(await openBox(b, v2, 'aad-1'), { grade: 10 });
  assert.equal(await openBox(c, v2, 'aad-1'), null);
  assert.equal(await openBox(a, v2, 'wrong-aad'), null);

  // Tampering or stripping kct fails decryption
  const badKct = structuredClone(v2);
  badKct.keys[a.epk].kct = (badKct.keys[a.epk].kct[0] === 'A' ? 'B' : 'A') + badKct.keys[a.epk].kct.slice(1);
  assert.equal(await openBox(a, badKct, 'aad-1'), null);
  const stripped = structuredClone(v2);
  delete stripped.keys[a.epk].kct;
  assert.equal(await openBox(a, stripped, 'aad-1'), null);

  // Legacy v1 X25519 still works
  const v1 = await sealBox([a.epk], { legacy: true }, 'aad-v1');
  assert.equal(v1.v, 1);
  assert.equal(v1.keys[a.epk].kct, undefined);
  assert.deepEqual(await openBox(a, v1, 'aad-v1'), { legacy: true });

  // Mixed recipients: hybrid a + legacy b
  const mixed = await sealBox([{ epk: a.epk, kek: a.kek }, b.epk], { mixed: 42 }, 'aad-mix');
  assert.equal(mixed.v, 2);
  assert.ok(mixed.keys[a.epk].kct);
  assert.equal(mixed.keys[b.epk].kct, undefined);
  assert.deepEqual(await openBox(a, mixed, 'aad-mix'), { mixed: 42 });
  assert.deepEqual(await openBox(b, mixed, 'aad-mix'), { mixed: 42 });
});
