'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'swaggeroo-test-'));
process.env.ADMIN_EMAIL = 'admin@example.com';
process.env.ADMIN_PASSWORD = 'correct-horse-battery';
delete process.env.ANTHROPIC_API_KEY;
const { app, db, ensureColumn, migrate } = require('../server');

let server, base, cookie = '';
const req = async (method, url, body, opts = {}) => {
  const headers = { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(opts.cookie === false ? {} : { Cookie: opts.cookie || cookie }), ...(opts.headers || {}) };
  const r = await fetch(base + url, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  return { status: r.status, headers: r.headers, json: await r.json().catch(() => null) };
};
const order = extra => ({ companyName: 'Acme', contactName: 'Jo', contactEmail: 'jo@example.com', contactPhone: '555', inHandDate: '2027-03-01', budget: '$2,500 - $4,000',
  items: [{ category: 'Drinkware - Mugs/Tumblers', quantity: '250', decoration: 'Laser Engrave' }, { category: 'Apparel - Polos', quantity: '100', sizes: { M: '60', L: '40' } }], ...extra });

before(async () => { server = app.listen(0); base = 'http://127.0.0.1:' + server.address().port; });
after(() => { server.close(); db.close(); fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }); });

test('data and the CRM page need a login', async () => {
  assert.strictEqual((await req('GET', '/api/leads', null, { cookie: false })).status, 401);
  assert.strictEqual((await req('POST', '/api/leads', { company: 'X' }, { cookie: false })).status, 401);
  const page = await req('GET', '/', null, { cookie: false });
  assert.strictEqual(page.status, 302);
  assert.strictEqual(page.headers.get('location'), '/login');
});

test('login rejects a wrong password and accepts the right one', async () => {
  assert.strictEqual((await req('POST', '/api/login', { email: 'admin@example.com', password: 'nope' }, { cookie: false })).status, 401);
  const ok = await req('POST', '/api/login', { email: 'ADMIN@example.com', password: 'correct-horse-battery' }, { cookie: false });
  assert.strictEqual(ok.status, 200);
  cookie = ok.headers.get('set-cookie').split(';')[0];
  assert.match(ok.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);
  assert.strictEqual((await req('GET', '/api/me')).json.user.role, 'admin');
});

test('leads and deals: create, list, update, delete', async () => {
  const { json: { id } } = await req('POST', '/api/leads', { company: 'Blue Ridge', qty: '600', budget: 4000, source: 'Referral', bogus: 'dropped' });
  let rows = (await req('GET', '/api/leads')).json.rows;
  assert.deepStrictEqual([rows.length, rows[0].company, rows[0].qty, rows[0].bogus], [1, 'Blue Ridge', 600, undefined]);
  assert.strictEqual((await req('POST', '/api/leads', { contact: 'no company' })).status, 400);

  const deal = (await req('POST', '/api/deals', { company: 'Blue Ridge', title: 'Tumblers', value: 8700, stage: 1 })).json.id;
  assert.strictEqual((await req('PATCH', '/api/deals/' + deal, { stage: 99 })).status, 200);
  rows = (await req('GET', '/api/deals')).json.rows;
  assert.deepStrictEqual([rows[0].stage, rows[0].value, rows[0].title], [5, 8700, 'Tumblers']);
  assert.strictEqual((await req('PATCH', '/api/deals/missing', { stage: 1 })).status, 404);

  await req('DELETE', '/api/leads/' + id);
  assert.strictEqual((await req('GET', '/api/leads')).json.rows.length, 0);
  assert.strictEqual((await req('GET', '/api/users; DROP TABLE leads')).status, 404);
});

test('the public order form creates a lead without a login', async () => {
  const r = await req('POST', '/api/order-requests', order(), { cookie: false });
  assert.strictEqual(r.status, 200);
  const lead = (await req('GET', '/api/leads')).json.rows[0];
  assert.deepStrictEqual([lead.company, lead.source, lead.status, lead.qty, lead.budget, lead.interest, lead.inHand, lead.owner, lead.createdBy], ['Acme', 'Order form', 'New', 350, 2500, 'Drinkware', '2027-03-01', '', 'Order form']);
  assert.match(lead.notes, /Item 2: 100 × Apparel - Polos · Sizes: M:60 L:40/);
});

test('the order form rejects incomplete requests and drops bot submissions', async () => {
  const bad = await req('POST', '/api/order-requests', order({ contactEmail: 'nope', items: [] }), { cookie: false });
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.json.errors.length, 2);
  assert.strictEqual((await req('POST', '/api/order-requests', order({ website: 'spam' }), { cookie: false })).status, 200);
  assert.strictEqual((await req('GET', '/api/leads')).json.rows.length, 1);
});

test('writes from another site are refused', async () => {
  const r = await req('POST', '/api/leads', { company: 'Evil' }, { headers: { Origin: 'https://evil.example' } });
  assert.strictEqual(r.status, 403);
});

test('admins manage the team; members cannot', async () => {
  assert.strictEqual((await req('POST', '/api/users', { email: 'sam@example.com', name: 'Sam', password: 'short' })).status, 400);
  const { json: { id } } = await req('POST', '/api/users', { email: 'sam@example.com', name: 'Sam', password: 'long-enough-password' });
  const login = await req('POST', '/api/login', { email: 'sam@example.com', password: 'long-enough-password' }, { cookie: false });
  const sam = login.headers.get('set-cookie').split(';')[0];
  assert.strictEqual((await req('GET', '/api/leads', null, { cookie: sam })).status, 200);
  assert.strictEqual((await req('GET', '/api/users', null, { cookie: sam })).status, 403);
  assert.strictEqual((await req('DELETE', '/api/users/' + id)).status, 200);
  assert.strictEqual((await req('GET', '/api/leads', null, { cookie: sam })).status, 401);
});

test('AI is off without a key, and sign-out ends the session', async () => {
  assert.strictEqual((await req('GET', '/api/me')).json.ai, false);
  assert.strictEqual((await req('POST', '/api/ai', { prompt: 'hi' })).status, 503);
  assert.strictEqual((await req('POST', '/api/logout')).status, 200);
  assert.strictEqual((await req('GET', '/api/leads')).status, 401);
});

const asBot = token => ({ cookie: false, headers: { Authorization: 'Bearer ' + token } });

test('admins create named bot keys; the secret is shown once and stored only as a hash', async () => {
  const login = await req('POST', '/api/login', { email: 'admin@example.com', password: 'correct-horse-battery' }, { cookie: false });
  assert.strictEqual(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];

  assert.strictEqual((await req('POST', '/api/keys', {})).status, 400);
  assert.strictEqual((await req('POST', '/api/keys', { name: 'Marcus Bell', scopes: ['admin'] })).status, 400);
  const made = await req('POST', '/api/keys', { name: 'Marcus Bell' });
  assert.strictEqual(made.status, 200);
  const secret = made.json.key;
  assert.match(secret, /^swg_[A-Za-z0-9_-]{20,}$/);
  assert.strictEqual(made.json.prefix, secret.slice(0, 12));
  assert.deepStrictEqual(made.json.scopes, ['read', 'leads:write', 'deals:write']);
  assert.notStrictEqual(secret, 'correct-horse-battery');

  const listed = (await req('GET', '/api/keys')).json.rows.find(k => k.id === made.json.id);
  assert.strictEqual(listed.name, 'Marcus Bell');
  assert.strictEqual(listed.prefix, made.json.prefix);
  assert.strictEqual(listed.key, undefined);
  assert.strictEqual(listed.revokedAt, null);
  const stored = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(made.json.id);
  assert.notStrictEqual(stored.key_hash, secret);
  assert.ok(!JSON.stringify(stored).includes(secret));
  assert.strictEqual((await req('POST', '/api/login', { email: 'admin@example.com', password: secret }, { cookie: false })).status, 401);
  assert.strictEqual((await req('POST', '/api/keys', { name: 'marcus bell' })).status, 400);

  const member = await req('POST', '/api/users', { email: 'riley@example.com', name: 'Riley', password: 'long-enough-password' });
  const rileyLogin = await req('POST', '/api/login', { email: 'riley@example.com', password: 'long-enough-password' }, { cookie: false });
  const riley = rileyLogin.headers.get('set-cookie').split(';')[0];
  assert.strictEqual((await req('GET', '/api/keys', null, { cookie: riley })).status, 403);
  assert.strictEqual((await req('POST', '/api/keys', { name: 'Nope' }, { cookie: riley })).status, 403);
  assert.strictEqual((await req('GET', '/api/leads', null, { cookie: riley })).status, 200);

  const b = asBot(secret);
  const me = await req('GET', '/api/me', null, b);
  assert.deepStrictEqual([me.status, me.json.user.name, me.json.user.role, me.json.ai], [200, 'Marcus Bell', 'bot', false]);
  assert.deepStrictEqual(me.json.user.scopes, ['read', 'leads:write', 'deals:write']);

  const lead = await req('POST', '/api/leads', { company: 'Northwind', status: 'New', owner: 'Tessa Ramirez', createdBy: 'Admin' }, b);
  assert.strictEqual(lead.status, 200);
  let got = (await req('GET', '/api/leads', null, b)).json.rows.find(l => l.id === lead.json.id);
  assert.deepStrictEqual([got.company, got.owner, got.status, got.createdBy, got.updatedBy], ['Northwind', 'Tessa Ramirez', 'New', 'Marcus Bell', 'Marcus Bell']);
  assert.strictEqual((await req('PATCH', '/api/leads/' + lead.json.id, { status: 'Contacted', owner: 'Riley', ownerUserId: member.json.id }, b)).status, 200);
  got = (await req('GET', '/api/leads', null, b)).json.rows.find(l => l.id === lead.json.id);
  assert.deepStrictEqual([got.status, got.owner, got.ownerUserId, got.createdBy, got.updatedBy], ['Contacted', 'Riley', member.json.id, 'Marcus Bell', 'Marcus Bell']);
  assert.strictEqual((await req('PATCH', '/api/leads/' + lead.json.id, { ownerUserId: 'not-a-person' }, b)).status, 400);

  const deal = await req('POST', '/api/deals', { company: 'Northwind', title: 'Polos', value: 1200, stage: 0, owner: 'Riley', ownerUserId: member.json.id, leadId: lead.json.id }, b);
  assert.strictEqual(deal.status, 200);
  assert.strictEqual((await req('PATCH', '/api/deals/' + deal.json.id, { stage: 4 }, b)).status, 200);
  let moved = (await req('GET', '/api/deals', null, b)).json.rows.find(d => d.id === deal.json.id);
  assert.strictEqual(moved.stage, 4);
  assert.strictEqual(moved.owner, 'Riley');
  assert.strictEqual(moved.ownerUserId, member.json.id);
  assert.strictEqual(moved.createdBy, 'Marcus Bell');
  assert.ok(moved.stageAt > 0);
  assert.strictEqual((await req('PATCH', '/api/deals/' + deal.json.id, { stage: 9 }, b)).status, 200);
  moved = (await req('GET', '/api/deals', null, b)).json.rows.find(d => d.id === deal.json.id);
  assert.strictEqual(moved.stage, 5);

  const cross = await req('POST', '/api/leads', { company: 'Bot Origin' }, { cookie: false, headers: { Authorization: 'Bearer ' + secret, Origin: 'https://bot.example' } });
  assert.strictEqual(cross.status, 200);
  assert.strictEqual((await req('POST', '/api/leads', { company: 'Evil' }, { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.strictEqual((await req('GET', '/api/leads', null, { headers: { Authorization: 'Bearer swg_not-a-real-key' } })).status, 401);

  for (const [method, url, body] of [
    ['GET', '/api/users', null],
    ['POST', '/api/users', { email: 'x@example.com', name: 'X', password: 'long-enough-password', role: 'admin' }],
    ['DELETE', '/api/users/' + member.json.id, null],
    ['GET', '/api/keys', null],
    ['POST', '/api/keys', { name: 'Tessa Ramirez' }],
    ['DELETE', '/api/keys/' + made.json.id, null],
    ['POST', '/api/password', { current: 'correct-horse-battery', next: 'a-different-password' }],
    ['POST', '/api/logout', null],
    ['POST', '/api/ai', { prompt: 'hi' }],
  ]) assert.strictEqual((await req(method, url, body, b)).status, 403, method + ' ' + url);

  const readOnly = (await req('POST', '/api/keys', { name: 'Read only', scopes: ['read'] })).json.key;
  const leadWriter = (await req('POST', '/api/keys', { name: 'Lead writer', scopes: 'leads:write' })).json.key;
  const dealWriter = (await req('POST', '/api/keys', { name: 'Deal writer', scopes: ['deals:write'] })).json.key;
  const locked = (await req('POST', '/api/keys', { name: 'Locked', scopes: [] })).json.key;
  assert.strictEqual((await req('GET', '/api/deals', null, asBot(readOnly))).status, 200);
  assert.strictEqual((await req('POST', '/api/leads', { company: 'Nope' }, asBot(readOnly))).status, 403);
  assert.strictEqual((await req('PATCH', '/api/deals/' + deal.json.id, { stage: 1 }, asBot(readOnly))).status, 403);
  assert.strictEqual((await req('DELETE', '/api/leads/' + lead.json.id, null, asBot(readOnly))).status, 403);
  assert.strictEqual((await req('GET', '/api/leads', null, asBot(leadWriter))).status, 403);
  const written = await req('POST', '/api/leads', { company: 'Writer Co', owner: 'Pat', status: 'New' }, asBot(leadWriter));
  assert.strictEqual(written.status, 200);
  assert.strictEqual((await req('PATCH', '/api/leads/' + written.json.id, { status: 'Contacted' }, asBot(leadWriter))).status, 200);
  assert.strictEqual((await req('POST', '/api/deals', { company: 'Writer Co' }, asBot(leadWriter))).status, 403);
  const dealt = await req('POST', '/api/deals', { company: 'Deal Co', stage: 1, owner: 'Pat' }, asBot(dealWriter));
  assert.strictEqual(dealt.status, 200);
  assert.strictEqual((await req('PATCH', '/api/deals/' + dealt.json.id, { stage: 3 }, asBot(dealWriter))).status, 200);
  assert.strictEqual((await req('POST', '/api/leads', { company: 'Deal Co' }, asBot(dealWriter))).status, 403);
  assert.strictEqual((await req('GET', '/api/deals', null, asBot(dealWriter))).status, 403);
  assert.strictEqual((await req('GET', '/api/me', null, asBot(locked))).status, 200);
  assert.strictEqual((await req('GET', '/api/leads', null, asBot(locked))).status, 403);
  const kept = (await req('GET', '/api/leads')).json.rows.find(l => l.id === written.json.id);
  assert.deepStrictEqual([kept.company, kept.status, kept.owner, kept.createdBy, kept.updatedBy], ['Writer Co', 'Contacted', 'Pat', 'Lead writer', 'Lead writer']);
  const dealKept = (await req('GET', '/api/deals')).json.rows.find(d => d.id === dealt.json.id);
  assert.strictEqual(dealKept.stage, 3);
  assert.strictEqual(dealKept.owner, 'Pat');
  assert.strictEqual(dealKept.createdBy, 'Deal writer');

  assert.strictEqual((await req('DELETE', '/api/keys/' + made.json.id)).status, 200);
  assert.ok((await req('GET', '/api/keys')).json.rows.find(k => k.id === made.json.id).revokedAt);
  assert.strictEqual((await req('GET', '/api/leads', null, b)).status, 401);
  assert.strictEqual((await req('PATCH', '/api/leads/' + lead.json.id, { status: 'Lost' }, b)).status, 401);
  assert.strictEqual((await req('POST', '/api/keys', { name: 'Marcus Bell', scopes: ['read'] })).status, 200);
  assert.strictEqual((await req('DELETE', '/api/keys/missing-key')).status, 404);

  const human = await req('POST', '/api/leads', { company: 'Human Co', owner: 'Admin' });
  assert.strictEqual((await req('GET', '/api/leads')).json.rows.find(l => l.id === human.json.id).createdBy, 'Admin');
  assert.strictEqual((await req('DELETE', '/api/users/' + member.json.id)).status, 200);
  got = (await req('GET', '/api/leads')).json.rows.find(l => l.id === lead.json.id);
  assert.strictEqual(got.owner, 'Riley');
  assert.strictEqual(got.ownerUserId, '');
  assert.strictEqual((await req('GET', '/api/leads', null, { cookie: riley })).status, 401);
});

test('schema migration adds columns without dropping rows', async () => {
  const before = db.prepare('SELECT id, company FROM leads ORDER BY company').all();
  db.exec('CREATE TABLE legacy_leads (id TEXT PRIMARY KEY, company TEXT, created_at INTEGER)');
  db.prepare('INSERT INTO legacy_leads (id, company, created_at) VALUES (?,?,?)').run('keep-me', 'Old Co', 100);
  ensureColumn('legacy_leads', 'owner', 'TEXT');
  ensureColumn('legacy_leads', 'owner', 'TEXT');
  const legacy = db.prepare('SELECT company, created_at, owner FROM legacy_leads WHERE id = ?').get('keep-me');
  assert.deepStrictEqual([legacy.company, legacy.created_at, legacy.owner], ['Old Co', 100, null]);
  migrate();
  migrate();
  const cols = db.prepare('PRAGMA table_info(leads)').all().map(c => c.name);
  for (const name of ['owner', 'owner_user_id', 'created_by', 'updated_by']) assert.ok(cols.includes(name), name);
  assert.strictEqual(cols.filter(name => name === 'owner').length, 1);
  assert.deepStrictEqual(db.prepare('SELECT id, company FROM leads ORDER BY company').all(), before);
  db.prepare('INSERT INTO leads (id, company, created_at) VALUES (?,?,?)').run('legacy-row', 'Legacy Co', 50);
  const legacyLead = (await req('GET', '/api/leads')).json.rows.find(l => l.id === 'legacy-row');
  assert.strictEqual(legacyLead.company, 'Legacy Co');
  assert.strictEqual(legacyLead.owner, '');
  assert.strictEqual(legacyLead.createdBy, '');
});
