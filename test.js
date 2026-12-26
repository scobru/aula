import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from './server.js';

// random per run: no credential-looking literals in the repo
const PW = crypto.randomBytes(9).toString('hex'), PW2 = PW + '2';
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'aula-'));
const server = createServer({ data, maxUpload: 1000 });
let base;
const closeServer = s => new Promise(r => { s.closeAllConnections?.(); s.listening ? s.close(() => r()) : (s.close(), r()); });
after(async () => { await closeServer(server); fs.rmSync(data, { recursive: true, force: true }); });

const call = async (token, method, url, body, raw) => {
  const r = await fetch(base + url, {
    method,
    headers: { ...(token && { Authorization: 'Bearer ' + token }), ...(body && !raw && { 'Content-Type': 'application/json' }) },
    body: raw ? body : body && JSON.stringify(body),
  });
  const type = r.headers.get('content-type') || '';
  return { status: r.status, body: type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()), type };
};
const signup = async name => (await call(null, 'POST', '/api/register', { name, username: name.replace(/\W/g, ''), password: PW })).body.token;
const ok = async (p, status = 200) => { const r = await p; assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };

let teacher, ann, bob, cid, codes;
before(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; r(); }));
  [teacher, ann, bob] = [await signup('teacher'), await signup('ann'), await signup('bob')];
  const c = await ok(call(teacher, 'POST', '/api/classes', { name: 'Math', section: '5B 2026/7' }));
  cid = c.id;
  codes = (await ok(call(teacher, 'GET', `/api/classes/${cid}`))).class;
  await ok(call(ann, 'POST', '/api/join', { code: codes.code.toLowerCase() }));
  await ok(call(bob, 'POST', '/api/join', { code: codes.code }));
  assert.equal(codes.section, '5B 2026/7');
  await ok(call(teacher, 'PATCH', `/api/classes/${cid}`, { section: '5B 2026/27' }));
  assert.equal((await ok(call(ann, 'GET', '/api/classes'))).find(x => x.id === cid).section, '5B 2026/27');
});

test('auth: unauthenticated, wrong password, logout, password change', async () => {
  await ok(call(null, 'GET', '/api/classes'), 401);
  await ok(call(null, 'POST', '/api/login', { username: 'ann', password: 'x' + PW }), 401);
  const t = (await ok(call(null, 'POST', '/api/login', { username: 'bob', password: PW }))).token;
  await ok(call(t, 'POST', '/api/logout'));
  await ok(call(t, 'GET', '/api/me'), 401);
  const c = await signup('carl'), c2 = (await ok(call(null, 'POST', '/api/login', { username: 'carl', password: PW }))).token;
  await ok(call(c, 'POST', '/api/password', { old: 'x' + PW, new: PW2 }), 403);
  await ok(call(c, 'POST', '/api/password', { old: PW, new: PW2 }));
  await ok(call(c2, 'GET', '/api/me'), 401); // other sessions die
  await ok(call(c, 'GET', '/api/me'));
  await ok(call(c, 'PUT', '/api/me', { name: 'Carlo' }));
  assert.equal((await call(c, 'GET', '/api/me')).body.name, 'Carlo');
});

test('usernames: validated, unique, case-insensitive', async () => {
  const reg = username => call(null, 'POST', '/api/register', { name: 'X', username, password: PW });
  await ok(reg('no'), 400); await ok(reg('has space'), 400); await ok(reg('bad@mail.com'), 400);
  await ok(reg('Zed_1')); await ok(reg('zed_1'), 409);
  await ok(call(null, 'POST', '/api/login', { username: 'ZED_1', password: PW }));
});

test('membership: codes, roles, co-teacher, leave/remove, owner rules', async () => {
  const dana = await signup('dana'), eve = await signup('eve');
  await ok(call(dana, 'GET', `/api/classes/${cid}`), 404);
  assert.equal((await ok(call(ann, 'GET', `/api/classes/${cid}`))).class.code, undefined);
  await ok(call(dana, 'POST', '/api/join', { code: codes.teacher_code }));
  assert.equal((await ok(call(dana, 'GET', `/api/classes/${cid}`))).role, 'teacher');
  await ok(call(eve, 'POST', '/api/join', { code: codes.code }));
  const people = (await ok(call(teacher, 'GET', `/api/classes/${cid}`))).people;
  const eveId = people.find(p => p.name === 'eve').id, danaId = people.find(p => p.name === 'dana').id, teacherId = people.find(p => p.name === 'teacher').id;
  await ok(call(eve, 'DELETE', `/api/classes/${cid}/members/${danaId}`), 403);
  await ok(call(dana, 'DELETE', `/api/classes/${cid}/members/${teacherId}`), 403, 'owner stays');
  await ok(call(dana, 'DELETE', `/api/classes/${cid}/members/${eveId}`)); // co-teacher removes student
  await ok(call(eve, 'GET', `/api/classes/${cid}`), 404);
  await ok(call(dana, 'DELETE', `/api/classes/${cid}/members/${danaId}`)); // leaves
  await ok(call(dana, 'DELETE', `/api/classes/${cid}`), 404);
});

test('assignment flow: attachments, private comments, grade hidden until returned', async () => {
  await ok(call(ann, 'POST', `/api/classes/${cid}/posts`, { kind: 'announcement', body: 'hi' }), 403);
  const { id: pid } = await ok(call(teacher, 'POST', `/api/classes/${cid}/posts`, { kind: 'assignment', title: 'HW1', body: 'solve', points: 10, topic: 'Algebra' }));
  assert.equal((await ok(call(ann, 'GET', '/api/notifications'))).items.some(n => n.kind === 'post'), true);
  await ok(call(teacher, 'POST', `/api/files?post=${pid}&name=sheet.txt`, 'sheet', true));

  const up = await ok(call(ann, 'POST', `/api/files?post=${pid}&name=my%20work.txt`, 'answer', true));
  await ok(call(ann, 'POST', `/api/files?post=${pid}&name=big`, 'x'.repeat(1001), true), 413);
  await ok(call(ann, 'POST', `/api/posts/${pid}/private`, { body: 'is this right?' }));
  await ok(call(ann, 'PUT', `/api/posts/${pid}/submission`, { text: 'my answer', submit: true }));

  const t = await ok(call(teacher, 'GET', `/api/posts/${pid}`));
  assert.equal(t.submissions.length, 1);
  assert.equal(t.submissions[0].private[0].body, 'is this right?');
  assert.equal((await call(teacher, 'GET', `/api/files/${up.id}`)).body.toString(), 'answer');
  await ok(call(bob, 'GET', `/api/files/${up.id}`), 404);
  assert.equal((await ok(call(bob, 'GET', `/api/posts/${pid}`))).submission, null);

  const sid = t.submissions[0].id;
  await ok(call(teacher, 'POST', `/api/posts/${pid}/private`, { body: 'yes', submission: sid }));
  await ok(call(teacher, 'PUT', `/api/submissions/${sid}/grade`, { grade: 11 }), 400);
  await ok(call(ann, 'PUT', `/api/submissions/${sid}/grade`, { grade: 10 }), 403);
  await ok(call(teacher, 'PUT', `/api/submissions/${sid}/grade`, { grade: 9, feedback: 'good' })); // draft grade
  let mine = (await ok(call(ann, 'GET', `/api/posts/${pid}`))).submission;
  assert.deepEqual([mine.grade, mine.feedback], [null, null], 'hidden before return');
  await ok(call(ann, 'PUT', `/api/posts/${pid}/submission`, { text: 'edit', submit: true })); // still editable
  assert.equal((await ok(call(teacher, 'POST', `/api/posts/${pid}/return`))).returned, 1);
  mine = (await ok(call(ann, 'GET', `/api/posts/${pid}`))).submission;
  assert.deepEqual([mine.grade, mine.feedback], [9, 'good']);
  await ok(call(ann, 'PUT', `/api/posts/${pid}/submission`, { text: 'edit', submit: true }), 409);

  const book = await ok(call(teacher, 'GET', `/api/classes/${cid}/grades`));
  assert.equal(book.rows.find(r => r.name === 'ann').cells[0].grade, 9);
  const work = await ok(call(ann, 'GET', '/api/work'));
  assert.equal(work.find(w => w.id === pid).grade, 9);

  await ok(call(teacher, 'PATCH', `/api/posts/${pid}`, { title: 'HW1 (v2)', topic: 'Calculus' }));
  assert.equal((await ok(call(ann, 'GET', `/api/posts/${pid}`))).post.topic, 'Calculus');
  await ok(call(teacher, 'DELETE', `/api/posts/${pid}`));
  assert.deepEqual(fs.readdirSync(path.join(data, 'files')), [], 'files removed from disk');
});

test('quiz: auto-graded, answers hidden until submitted, single attempt', async () => {
  const quiz = [{ q: '2+2', options: ['3', '4'], answer: 1 }, { q: '3+3', options: ['6', '7', '8'], answer: 0 }];
  await ok(call(teacher, 'POST', `/api/classes/${cid}/posts`, { kind: 'quiz', title: 'Q1', quiz: [{ q: 'x', options: ['a'], answer: 0 }] }), 400);
  const { id: pid } = await ok(call(teacher, 'POST', `/api/classes/${cid}/posts`, { kind: 'quiz', title: 'Q1', quiz }));
  const before = await ok(call(ann, 'GET', `/api/posts/${pid}`));
  assert.equal(before.quiz.some(x => 'answer' in x), false, 'no answer key before submitting');
  await ok(call(ann, 'POST', `/api/posts/${pid}/quiz`, { answers: [1] }), 400);
  assert.deepEqual(await ok(call(ann, 'POST', `/api/posts/${pid}/quiz`, { answers: [1, 2] })), { score: 1, total: 2 });
  await ok(call(ann, 'POST', `/api/posts/${pid}/quiz`, { answers: [1, 0] }), 409);
  const after = await ok(call(ann, 'GET', `/api/posts/${pid}`));
  assert.equal(after.submission.grade, 1);
  assert.equal(after.quiz[0].answer, 1);
});

test('scheduled posts are hidden from students; comments; archive makes class read-only', async () => {
  const future = new Date(Date.now() + 864e5).toISOString();
  const { id: pid } = await ok(call(teacher, 'POST', `/api/classes/${cid}/posts`, { kind: 'material', title: 'Later', publish_at: future }));
  await ok(call(ann, 'GET', `/api/posts/${pid}`), 404);
  assert.equal((await ok(call(ann, 'GET', `/api/classes/${cid}`))).posts.some(p => p.id === pid), false);
  assert.equal((await ok(call(teacher, 'GET', `/api/classes/${cid}`))).posts.some(p => p.id === pid), true);
  await ok(call(teacher, 'PATCH', `/api/posts/${pid}`, { publish_at: null }));
  await ok(call(ann, 'POST', `/api/posts/${pid}/comments`, { body: 'thanks' }));
  const view = await ok(call(ann, 'GET', `/api/posts/${pid}`));
  assert.equal(view.comments.length, 1);
  await ok(call(bob, 'DELETE', `/api/comments/${view.comments[0].id}`), 403);
  assert.equal((await ok(call(teacher, 'GET', '/api/notifications'))).items.some(n => n.kind === 'comment'), true, 'post author is notified');
});

test('archive and delete class', async () => {
  const { id } = await ok(call(teacher, 'POST', '/api/classes', { name: 'Old' }));
  const { class: c } = await ok(call(teacher, 'GET', `/api/classes/${id}`));
  await ok(call(ann, 'POST', '/api/join', { code: c.code }));
  await ok(call(teacher, 'PATCH', `/api/classes/${id}`, { archived: true }));
  await ok(call(teacher, 'POST', `/api/classes/${id}/posts`, { kind: 'announcement', body: 'x' }), 409);
  await ok(call(bob, 'POST', '/api/join', { code: c.code }), 409);
  await ok(call(ann, 'DELETE', `/api/classes/${id}`), 403);
  await ok(call(teacher, 'PATCH', `/api/classes/${id}`, { archived: false }));
  await ok(call(teacher, 'DELETE', `/api/classes/${id}`));
  await ok(call(ann, 'GET', `/api/classes/${id}`), 404);
});

test('grades csv neutralizes formulas', async () => {
  const f = await signup('=cmd');
  await ok(call(f, 'POST', '/api/join', { code: codes.code }));
  const r = await call(teacher, 'GET', `/api/classes/${cid}/grades.csv`);
  assert.match(r.type, /text\/csv/);
  assert.match(r.body.toString(), /"'=cmd"/);
});

test('audience: a post can be limited to selected students', async () => {
  const ids = Object.fromEntries((await ok(call(teacher, 'GET', `/api/classes/${cid}`))).people.map(p => [p.name, p.id]));
  await ok(call(teacher, 'POST', `/api/classes/${cid}/posts`, { kind: 'assignment', title: 'X', audience: [] }), 400);
  await ok(call(teacher, 'POST', `/api/classes/${cid}/posts`, { kind: 'assignment', title: 'X', audience: [ids.teacher] }), 400, 'teachers are not an audience');
  await ok(call(teacher, 'POST', `/api/classes/${cid}/posts`, { kind: 'assignment', title: 'X', audience: ['nobody'] }), 400);
  const { id: pid } = await ok(call(teacher, 'POST', `/api/classes/${cid}/posts`, { kind: 'assignment', title: 'Only Ann', due: new Date(Date.now() + 864e5).toISOString(), audience: [ids.ann] }));
  const seen = async tok => (await ok(call(tok, 'GET', `/api/classes/${cid}`))).posts.some(p => p.id === pid);
  assert.equal(await seen(ann), true); assert.equal(await seen(bob), false); assert.equal(await seen(teacher), true);
  assert.equal((await ok(call(ann, 'GET', `/api/classes/${cid}`))).posts.find(p => p.id === pid).audience, undefined, 'students never see who else is assigned');
  assert.deepEqual((await ok(call(teacher, 'GET', `/api/classes/${cid}`))).posts.find(p => p.id === pid).audience, [ids.ann]);
  assert.equal((await ok(call(ann, 'GET', `/api/posts/${pid}`))).post.audience, undefined);
  assert.deepEqual((await ok(call(teacher, 'GET', `/api/posts/${pid}`))).post.audience, [ids.ann]);
  for (const [m, u, b] of [['GET', `/api/posts/${pid}`], ['PUT', `/api/posts/${pid}/submission`, { text: 'x', submit: true }], ['POST', `/api/posts/${pid}/comments`, { body: 'x' }], ['POST', `/api/posts/${pid}/private`, { body: 'x' }]])
    await ok(call(bob, m, u, b), 404);
  await ok(call(bob, 'POST', `/api/links`, { post: pid, url: 'https://example.org' }), 404);
  assert.equal((await ok(call(ann, 'GET', '/api/work'))).some(w => w.id === pid), true);
  assert.equal((await ok(call(bob, 'GET', '/api/work'))).some(w => w.id === pid), false);
  assert.equal((await ok(call(bob, 'GET', '/api/notifications'))).items.some(n => n.data.title === 'Only Ann'), false);
  assert.equal((await ok(call(ann, 'GET', '/api/notifications'))).items.some(n => n.data.title === 'Only Ann'), true);
  await ok(call(teacher, 'PATCH', `/api/posts/${pid}`, { audience: [ids.ann, ids.bob] }));
  assert.equal(await seen(bob), true);
  await ok(call(teacher, 'PATCH', `/api/posts/${pid}`, { title: 'Renamed' })); // audience kept when not sent
  assert.equal(await seen(bob), true);
  await ok(call(teacher, 'PATCH', `/api/posts/${pid}`, { audience: null }));
  assert.equal((await ok(call(teacher, 'GET', `/api/posts/${pid}`))).post.audience, undefined);
});

test('links: attached to posts and submissions, http(s) only', async () => {
  const { id: pid } = await ok(call(teacher, 'POST', `/api/classes/${cid}/posts`, { kind: 'assignment', title: 'With links' }));
  for (const url of ['javascript:alert(1)', 'ftp://x.org/a', 'not a url', '', 'data:text/html,hi'])
    await ok(call(teacher, 'POST', '/api/links', { post: pid, url }), 400);
  const l = await ok(call(teacher, 'POST', '/api/links', { post: pid, url: 'https://example.org/page?q=1', title: 'Reading' }));
  assert.equal((await ok(call(ann, 'GET', `/api/posts/${pid}`))).files[0].url, 'https://example.org/page?q=1');
  assert.equal((await ok(call(ann, 'POST', '/api/links', { post: pid, url: 'https://youtu.be/abc' }))).name, 'youtu.be');
  await ok(call(teacher, 'GET', `/api/files/${l.id}`), 400, 'a link has no bytes to download');
  await ok(call(bob, 'DELETE', `/api/files/${l.id}`), 403);
  await ok(call(ann, 'PUT', `/api/posts/${pid}/submission`, { text: 'done', submit: true }));
  const sub = (await ok(call(teacher, 'GET', `/api/posts/${pid}`))).submissions[0];
  assert.equal(sub.files[0].url, 'https://youtu.be/abc');
  await ok(call(teacher, 'POST', `/api/posts/${pid}/return`)); // nothing graded: stays editable
  await ok(call(teacher, 'PUT', `/api/submissions/${sub.id}/grade`, { grade: null, return: true }));
  await ok(call(ann, 'POST', '/api/links', { post: pid, url: 'https://example.org' }), 409, 'locked once returned');
  await ok(call(teacher, 'DELETE', `/api/files/${l.id}`));
});

test('0.4 database (no audience/url columns) upgrades in place', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aula-up-'));
  const old = new DatabaseSync(path.join(dir, 'aula.db'));
  old.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, name TEXT NOT NULL, username TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, pw TEXT NOT NULL);
    CREATE TABLE classes(id TEXT PRIMARY KEY, name TEXT NOT NULL, section TEXT, code TEXT NOT NULL UNIQUE, teacher_code TEXT NOT NULL UNIQUE, owner_id TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE posts(id TEXT PRIMARY KEY, class_id TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT, body TEXT NOT NULL DEFAULT '', due TEXT, points REAL, topic TEXT, publish_at TEXT, quiz TEXT, created_at TEXT NOT NULL);
    CREATE TABLE files(id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL, user_id TEXT NOT NULL, post_id TEXT, submission_id TEXT);
    PRAGMA user_version=4;`);
  old.close();
  const s = createServer({ data: dir });
  const check = new DatabaseSync(path.join(dir, 'aula.db'));
  const cols = t => check.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
  assert.ok(cols('posts').includes('audience') && cols('files').includes('url'));
  check.close(); s.close(); fs.rmSync(dir, { recursive: true, force: true });
});

test('topics: create, rename, reorder, delete', async () => {
  const { id: c2 } = await ok(call(teacher, 'POST', '/api/classes', { name: 'Topics' }));
  const code2 = (await ok(call(teacher, 'GET', `/api/classes/${c2}`))).class.code;
  await ok(call(ann, 'POST', '/api/join', { code: code2 }));
  const list = async tok => (await ok(call(tok, 'GET', `/api/classes/${c2}`))).topics;
  const post = (topic, extra = {}) => ok(call(teacher, 'POST', `/api/classes/${c2}/posts`, { kind: 'material', title: topic + ' post', topic, ...extra }));

  await ok(call(ann, 'POST', `/api/classes/${c2}/topics`, { name: 'Nope' }), 403);
  await ok(call(teacher, 'POST', `/api/classes/${c2}/topics`, { name: '  ' }), 400);
  await ok(call(teacher, 'POST', `/api/classes/${c2}/topics`, { name: 'Algebra' }));
  assert.equal((await ok(call(teacher, 'POST', `/api/classes/${c2}/topics`, { name: 'algebra' }))).name, 'Algebra', 'case-insensitive, keeps the first spelling');
  const p1 = (await post('ALGEBRA')).id; // a post typed in another case joins the existing topic
  const p2 = (await post('Geometry')).id;
  await post('Music');
  assert.deepEqual(await list(teacher), ['Algebra', 'Geometry', 'Music']);
  assert.equal((await ok(call(teacher, 'GET', `/api/posts/${p1}`))).post.topic, 'Algebra');

  // students only see topic names that hold something visible to them; empty topics stay teacher-only
  await ok(call(teacher, 'POST', `/api/classes/${c2}/topics`, { name: 'Empty' }));
  assert.deepEqual(await list(ann), ['Algebra', 'Geometry', 'Music']);
  await post('Secret', { audience: [(await ok(call(teacher, 'GET', `/api/classes/${c2}`))).people.find(p => p.name === 'teacher').id] }).catch(() => {});
  assert.equal((await list(ann)).includes('Empty'), false);

  await ok(call(teacher, 'PUT', `/api/classes/${c2}/topics/order`, { names: ['Music', 'algebra'] })); // unlisted keep their order after
  assert.deepEqual((await list(teacher)).slice(0, 3), ['Music', 'Algebra', 'Geometry']);
  await ok(call(teacher, 'PUT', `/api/classes/${c2}/topics/order`, { names: 'x' }), 400);
  await ok(call(ann, 'PUT', `/api/classes/${c2}/topics/order`, { names: [] }), 403);

  await ok(call(teacher, 'PATCH', `/api/classes/${c2}/topics`, { from: 'Geometry', to: 'Algebra' }), 409);
  await ok(call(teacher, 'PATCH', `/api/classes/${c2}/topics`, { from: 'nothing', to: 'X' }), 404);
  await ok(call(teacher, 'PATCH', `/api/classes/${c2}/topics`, { from: 'Geometry', to: 'Shapes' }));
  assert.equal((await ok(call(ann, 'GET', `/api/posts/${p2}`))).post.topic, 'Shapes', 'posts follow the rename');
  await ok(call(teacher, 'PATCH', `/api/classes/${c2}/topics`, { from: 'Shapes', to: 'shapes' })); // case-only change is allowed
  assert.ok((await list(teacher)).includes('shapes'));

  await ok(call(teacher, 'DELETE', `/api/classes/${c2}/topics?name=SHAPES`));
  assert.equal((await ok(call(ann, 'GET', `/api/posts/${p2}`))).post.topic, null, 'its posts stay, without a topic');
  assert.equal((await list(teacher)).includes('shapes'), false);
  await ok(call(teacher, 'DELETE', `/api/classes/${c2}/topics?name=shapes`), 404);
  await ok(call(ann, 'DELETE', `/api/classes/${c2}/topics?name=Music`), 403);
});

test('existing post topics become topics on upgrade, with one spelling per class', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aula-tp-'));
  const old = new DatabaseSync(path.join(dir, 'aula.db'));
  old.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, name TEXT NOT NULL, username TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, pw TEXT NOT NULL);
    CREATE TABLE classes(id TEXT PRIMARY KEY, name TEXT NOT NULL, section TEXT, code TEXT NOT NULL UNIQUE, teacher_code TEXT NOT NULL UNIQUE, owner_id TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE posts(id TEXT PRIMARY KEY, class_id TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT, body TEXT NOT NULL DEFAULT '', due TEXT, points REAL, topic TEXT, publish_at TEXT, quiz TEXT, audience TEXT, created_at TEXT NOT NULL);
    CREATE TABLE files(id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL, user_id TEXT NOT NULL, post_id TEXT, submission_id TEXT, url TEXT);
    PRAGMA user_version=5;`);
  old.prepare("INSERT INTO classes(id, name, code, teacher_code, owner_id) VALUES('c', 'C', 'ABCDEF', 'ABCDEFGH', 'u')").run();
  const ins = old.prepare("INSERT INTO posts(id, class_id, user_id, kind, title, topic, created_at) VALUES(?,?,?,'material','t',?,?)");
  ins.run('p1', 'c', 'u', 'Verifiche', '2026-01-01'); ins.run('p2', 'c', 'u', 'Teoria', '2026-01-02'); ins.run('p3', 'c', 'u', 'verifiche', '2026-01-03'); ins.run('p4', 'c', 'u', null, '2026-01-04');
  old.close();
  const s = createServer({ data: dir });
  const check = new DatabaseSync(path.join(dir, 'aula.db'));
  assert.deepEqual(check.prepare('SELECT name FROM topics WHERE class_id=? ORDER BY position').all('c').map(r => r.name), ['Verifiche', 'Teoria']);
  assert.deepEqual(check.prepare('SELECT id, topic FROM posts ORDER BY id').all().map(r => r.topic), ['Verifiche', 'Teoria', 'Verifiche', null], 'one spelling per class');
  check.close(); s.close(); fs.rmSync(dir, { recursive: true, force: true });
});

test('deploy files agree with each other', () => {
  const read = f => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
  const cap = JSON.parse(read('./captain-definition'));
  assert.equal(cap.schemaVersion, 2);
  assert.ok(fs.existsSync(new URL(cap.dockerfilePath, import.meta.url)), 'captain-definition points at a real Dockerfile');
  const docker = read('./Dockerfile'), port = docker.match(/PORT=(\d+)/)[1];
  assert.match(docker, new RegExp(`EXPOSE ${port}\\b`));
  assert.match(docker, /HEALTHCHECK/);
  assert.match(docker, /HOST=0\.0\.0\.0/, 'must listen on all interfaces inside a container');
  assert.match(read('./compose.yml'), new RegExp(`:${port}"\\]`), 'compose maps the same container port');
  for (const f of ['server.js', 'package.json', 'web']) assert.ok(fs.existsSync(new URL('./' + f, import.meta.url)) && docker.includes(f), `Dockerfile copies ${f}`);
});

test('static files and path traversal', async () => {
  assert.equal((await call(null, 'GET', '/')).status, 200);
  assert.equal((await call(null, 'GET', '/../server.js')).status, 404);
  const font = await fetch(base + '/fonts/roboto-latin-400-normal.woff2');
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  assert.match(font.headers.get('cache-control'), /immutable/);
  assert.equal((await fetch(base + '/fonts/LICENSE.txt')).status, 404, 'only known types are served');
});

test('0.2 database (email column) migrates; old email still logs in as username', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aula-mig-'));
  const old = new DatabaseSync(path.join(dir, 'aula.db'));
  old.exec('CREATE TABLE classes(id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL UNIQUE, teacher_code TEXT NOT NULL UNIQUE, owner_id TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0)');
  const salt = 'ab'.repeat(16);
  old.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, pw TEXT NOT NULL); PRAGMA user_version=2;`);
  old.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('u1', 'Old', 'old@x.org', salt, crypto.scryptSync(PW, salt, 64).toString('hex'));
  old.close();
  const s = createServer({ data: dir });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const r = await fetch(`http://127.0.0.1:${s.address().port}/api/login`, { method: 'POST', body: JSON.stringify({ username: 'old@x.org', password: PW }) });
  assert.equal(r.status, 200);
  await closeServer(s); fs.rmSync(dir, { recursive: true, force: true });
});

test('password reset: only for students that belong solely to your classes', async () => {
  const [other, zoe, yan] = [await signup('otherteacher'), await signup('zoe'), await signup('yan')];
  const mine = (await ok(call(teacher, 'POST', '/api/classes', { name: 'Reset' }))).id;
  const mineCode = (await ok(call(teacher, 'GET', `/api/classes/${mine}`))).class.code;
  await ok(call(zoe, 'POST', '/api/join', { code: mineCode }));
  await ok(call(yan, 'POST', '/api/join', { code: mineCode }));
  const people = (await ok(call(teacher, 'GET', `/api/classes/${mine}`))).people;
  const id = n => people.find(p => p.name === n).id;
  await ok(call(zoe, 'POST', `/api/classes/${mine}/members/${id('yan')}/reset`), 403);        // student cannot
  await ok(call(teacher, 'POST', `/api/classes/${mine}/members/${id('teacher')}/reset`), 403); // teachers cannot be reset here
  // yan also joins a class the teacher does not teach -> hands off
  const theirs = (await ok(call(other, 'POST', '/api/classes', { name: 'Theirs' }))).id;
  await ok(call(yan, 'POST', '/api/join', { code: (await ok(call(other, 'GET', `/api/classes/${theirs}`))).class.code }));
  await ok(call(teacher, 'POST', `/api/classes/${mine}/members/${id('yan')}/reset`), 403);
  const r = await ok(call(teacher, 'POST', `/api/classes/${mine}/members/${id('zoe')}/reset`));
  assert.equal(r.username, 'zoe');
  await ok(call(zoe, 'GET', '/api/me'), 401, 'old session dies');
  await ok(call(null, 'POST', '/api/login', { username: 'zoe', password: PW }), 401);
  await ok(call(null, 'POST', '/api/login', { username: 'zoe', password: r.password }));
});

test('operator reset by username', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aula-op-'));
  const s = createServer({ data: dir });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${s.address().port}/api/`;
  await fetch(url + 'register', { method: 'POST', body: JSON.stringify({ name: 'Op', username: 'oper', password: PW }) });
  const pw = s.resetPassword('OPER');
  assert.equal((await fetch(url + 'login', { method: 'POST', body: JSON.stringify({ username: 'oper', password: pw }) })).status, 200);
  assert.equal(s.resetPassword('nobody'), null);
  await closeServer(s); fs.rmSync(dir, { recursive: true, force: true });
});

test('submission keep_date preserves submitted_at and non-finite numbers are rejected', async () => {
  const { id: cid } = await ok(call(teacher, 'POST', '/api/classes', { name: 'Edge' }));
  const code = (await ok(call(teacher, 'GET', `/api/classes/${cid}`))).class.code;
  const ada = await signup('edgestu');
  await ok(call(ada, 'POST', '/api/join', { code }));
  await ok(call(teacher, 'POST', `/api/classes/${cid}/posts`, '{"kind":"assignment","title":"Inf","points":1e500}', true), 400);
  const { id: pid } = await ok(call(teacher, 'POST', `/api/classes/${cid}/posts`, { kind: 'assignment', title: 'Keep' }));
  await ok(call(ada, 'PUT', `/api/posts/${pid}/submission`, { text: 'v1', submit: true }));
  const first = (await ok(call(ada, 'GET', `/api/posts/${pid}`))).submission.submitted_at;
  await new Promise(r => setTimeout(r, 15));
  await ok(call(ada, 'PUT', `/api/posts/${pid}/submission`, { text: 'v2', submit: true, keep_date: true }));
  const second = (await ok(call(ada, 'GET', `/api/posts/${pid}`))).submission;
  assert.equal(second.text, 'v2');
  assert.equal(second.submitted_at, first);
  const sid = (await ok(call(teacher, 'GET', `/api/posts/${pid}`))).submissions[0].id;
  await ok(call(teacher, 'PUT', `/api/submissions/${sid}/grade`, '{"grade":1e500}', true), 400);
});
