'use strict';
/* Swaggeroo CRM server: logins, bot API keys, leads and deals API, public order form intake, optional AI drafting. */
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PROD = process.env.NODE_ENV === 'production';
const SESSION_DAYS = 30;
const DAY = 864e5;

fs.mkdirSync(DATA_DIR, { recursive: true });
if (process.env.RAILWAY_ENVIRONMENT && !process.env.RAILWAY_VOLUME_MOUNT_PATH) {
  console.warn('WARNING: no Railway volume is attached. Records will be lost on the next deploy. Attach a volume mounted at ' + DATA_DIR + '.');
}
const db = new Database(path.join(DATA_DIR, 'swaggeroo.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

/* ---------- schema ---------- */
// Field types: s = short text, t = long text, n = non-negative number, i = pipeline stage (0-5).
const SPEC = {
  leads: { company: 's', contact: 's', email: 's', phone: 's', interest: 's', qty: 'n', budget: 'n', source: 's', status: 's', notes: 't', inHand: 's', owner: 's', ownerUserId: 's', createdAt: 'n' },
  deals: { company: 's', contact: 's', email: 's', value: 'n', title: 's', cat: 's', deco: 's', inHand: 's', stage: 'i', stageAt: 'n', notes: 't', leadId: 's', owner: 's', ownerUserId: 's', createdAt: 'n' },
};
const KEY_SCOPES = ['read', 'leads:write', 'deals:write'];
const snake = k => k.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
const sqlType = t => (t === 'n' ? 'REAL' : t === 'i' ? 'INTEGER' : 'TEXT');
for (const [table, spec] of Object.entries(SPEC)) {
  const cols = Object.entries(spec).map(([k, t]) => `${snake(k)} ${sqlType(t)}`).join(', ');
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, ${cols}, updated_at INTEGER)`);
}
db.exec(`
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, pass_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', created_at INTEGER);
  CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    key_prefix TEXT NOT NULL,
    scopes TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    created_by TEXT,
    revoked_at INTEGER,
    last_used_at INTEGER
  );
`);
// Existing production databases keep their rows. New columns are added in place, and only when missing.
function ensureColumn(table, name, type) {
  if (!/^[A-Za-z0-9_]+$/.test(table) || !/^[A-Za-z0-9_]+$/.test(name) || !/^[A-Z]+$/.test(type)) throw new Error('Bad column');
  const have = db.prepare('PRAGMA table_info(' + table + ')').all().some(c => c.name === name);
  if (!have) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + type);
}
function migrate() {
  for (const [table, spec] of Object.entries(SPEC)) {
    for (const [k, t] of Object.entries(spec)) ensureColumn(table, snake(k), sqlType(t));
    ensureColumn(table, 'created_by', 'TEXT');
    ensureColumn(table, 'updated_by', 'TEXT');
    ensureColumn(table, 'updated_at', 'INTEGER');
  }
}
migrate();

/* ---------- passwords and sessions ---------- */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [, salt, hash] = String(stored).split('$');
  if (!salt || !hash) return false;
  const want = Buffer.from(hash, 'hex');
  const got = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), want.length);
  return crypto.timingSafeEqual(want, got);
}
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 200;

function createUser(email, name, password, role) {
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO users (id, email, name, pass_hash, role, created_at) VALUES (?,?,?,?,?,?)')
    .run(id, email.toLowerCase().trim(), String(name || '').slice(0, 120), hashPassword(password), role === 'admin' ? 'admin' : 'member', Date.now());
  return id;
}
// The admin account follows ADMIN_EMAIL / ADMIN_PASSWORD. It is created on first start, and its
// password is reset whenever ADMIN_PASSWORD changes. A password changed in Settings is kept
// until the variable itself is changed again.
db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
(function syncAdmin() {
  const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
  const usable = ADMIN_EMAIL && ADMIN_PASSWORD && validEmail(ADMIN_EMAIL) && ADMIN_PASSWORD.length >= 10;
  const count = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (!usable) {
    if (!count) console.warn('No accounts exist. Set ADMIN_EMAIL and ADMIN_PASSWORD (10+ characters) and restart to create the first one.');
    return;
  }
  const email = ADMIN_EMAIL.toLowerCase().trim();
  const marker = db.prepare("SELECT value FROM meta WHERE key = 'admin_password_applied'").get();
  if (marker && checkPassword(ADMIN_PASSWORD, marker.value)) return; // variable unchanged since last applied
  const user = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (user) {
    db.prepare("UPDATE users SET pass_hash = ?, role = 'admin' WHERE id = ?").run(hashPassword(ADMIN_PASSWORD), user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    console.log(`Password updated for ${email} from ADMIN_PASSWORD`);
  } else {
    createUser(email, 'Admin', ADMIN_PASSWORD, 'admin');
    console.log(`Created admin account for ${email}`);
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('admin_password_applied', ?)").run(hashPassword(ADMIN_PASSWORD));
})();

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function setSession(res, token, maxAgeSec) {
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${PROD ? '; Secure' : ''}`);
}
function currentUser(req) {
  const token = cookies(req).sid;
  if (!token) return null;
  const row = db.prepare('SELECT u.id, u.email, u.name, u.role, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?').get(sha(token));
  if (!row || row.expires_at < Date.now()) return null;
  return { id: row.id, email: row.email, name: row.name, role: row.role };
}
// A Bearer header means "this request is the bot", even when the token is wrong.
// Falling back to the session cookie would let a bad key ride a browser login.
function bearerToken(req) {
  const header = String(req.headers.authorization || '');
  if (!/^Bearer\b/i.test(header)) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : '';
}
function actorFromKey(token) {
  if (!token) return null;
  const row = db.prepare('SELECT id, name, scopes, revoked_at, last_used_at FROM api_keys WHERE key_hash = ?').get(sha(token));
  if (!row || row.revoked_at) return null;
  const now = Date.now();
  if (!row.last_used_at || now - row.last_used_at > 60000) db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(now, row.id);
  return { kind: 'key', id: row.id, name: row.name, role: 'bot', scopes: String(row.scopes || '').split(',').filter(Boolean) };
}
function currentActor(req) {
  const token = bearerToken(req);
  if (token !== null) return actorFromKey(token);
  const user = currentUser(req);
  return user ? Object.assign({ kind: 'user' }, user) : null;
}
function actorLabel(user) {
  return String((user && (user.name || user.email)) || '').slice(0, 120);
}
function parseScopes(input) {
  if (input == null || input === '') return { scopes: KEY_SCOPES.slice() };
  const list = Array.isArray(input) ? input : String(input).split(',');
  const scopes = [];
  for (const raw of list) {
    const scope = String(raw).trim();
    if (!scope) continue;
    if (!KEY_SCOPES.includes(scope)) return { error: 'Scopes must be read, leads:write, and/or deals:write.' };
    if (!scopes.includes(scope)) scopes.push(scope);
  }
  return { scopes };
}
function publicKey(row) {
  return {
    id: row.id,
    name: row.name,
    prefix: row.key_prefix,
    scopes: String(row.scopes || '').split(',').filter(Boolean),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at || null,
    revokedAt: row.revoked_at || null,
  };
}

/* ---------- small in-memory rate limiter ---------- */
const buckets = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || b.reset < now) { buckets.set(key, { n: 1, reset: now + windowMs }); return false; }
  b.n += 1;
  return b.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (b.reset < now) buckets.delete(k); }, 10 * 60 * 1000).unref();

/* ---------- app ---------- */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  next();
});
app.use(express.json({ limit: '200kb' }));

// Cookie writes must come from this site. A Bearer key is server-to-server, so Origin does not apply to it.
// The JSON check still applies to every write, including bots.
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  if (bearerToken(req) === null) {
    const origin = req.headers.origin;
    if (origin) {
      let host = '';
      try { host = new URL(origin).host; } catch (e) { /* malformed */ }
      if (host !== req.headers.host) return res.status(403).json({ error: 'Cross-site request refused.' });
    }
  }
  if (req.headers['content-length'] > 0 && !req.is('application/json')) return res.status(415).json({ error: 'Send JSON.' });
  next();
});

app.get('/api/health', (req, res) => res.json({ ok: true }));

app.post('/api/login', (req, res) => {
  if (limited('login:' + req.ip, 10, 15 * 60 * 1000)) return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes and try again.' });
  const email = String((req.body && req.body.email) || '').toLowerCase().trim();
  const password = String((req.body && req.body.password) || '');
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !checkPassword(password, user.pass_hash)) return res.status(401).json({ error: 'That email and password do not match.' });
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?,?,?)').run(sha(token), user.id, Date.now() + SESSION_DAYS * DAY);
  setSession(res, token, SESSION_DAYS * 86400);
  res.json({ ok: true });
});

/* ---------- public order form intake ---------- */
const CATMAP = [['Headwear', 'Headwear'], ['Apparel', 'Apparel'], ['Drinkware', 'Drinkware'], ['Bags', 'Bags'], ['Writing', 'Writing Instruments'], ['Tech', 'Tech'], ['Office', 'Office'], ['Awards', 'Awards'], ['Signage', 'Signage'], ['Trade Show', 'Trade Show'], ['Safety', 'Safety / PPE']];
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
app.post('/api/order-requests', (req, res) => {
  if (limited('order:' + req.ip, 20, 60 * 60 * 1000)) return res.status(429).json({ error: 'Too many requests. Please try again later.' });
  const b = req.body || {};
  if (str(b.website, 10)) return res.json({ ok: true }); // honeypot: bots fill this hidden field
  const company = str(b.companyName, 200), contact = str(b.contactName, 200), email = str(b.contactEmail, 200), phone = str(b.contactPhone, 60), inHand = str(b.inHandDate, 10);
  const items = Array.isArray(b.items) ? b.items.slice(0, 25) : [];
  const errors = [];
  if (!company) errors.push('Company name is required.');
  if (!contact) errors.push('Contact name is required.');
  if (!validEmail(email)) errors.push('A valid email is required.');
  if (!phone) errors.push('Phone is required.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(inHand)) errors.push('In-hand date is required.');
  if (!items.length) errors.push('Add at least one product.');
  items.forEach((it, i) => {
    if (!str(it && it.category, 80)) errors.push(`Item ${i + 1}: choose a category.`);
    if (!(parseInt(it && it.quantity, 10) > 0)) errors.push(`Item ${i + 1}: enter a quantity.`);
  });
  if (errors.length) return res.status(400).json({ error: errors[0], errors });

  const qty = items.reduce((t, it) => t + parseInt(it.quantity, 10), 0);
  const firstCat = str(items[0].category, 80);
  const hit = CATMAP.find(c => firstCat.includes(c[0]));
  const budget = parseFloat((str(b.budget, 60).replace(/,/g, '').match(/\d+(\.\d+)?/) || [0])[0]) || 0;
  const lines = [];
  if (str(b.eventName, 200)) lines.push('Event: ' + str(b.eventName, 200));
  lines.push('In-hand date: ' + inHand);
  if (str(b.budget, 60)) lines.push('Budget: ' + str(b.budget, 60));
  if (str(b.artworkReady, 60)) lines.push('Artwork ready: ' + str(b.artworkReady, 60));
  const ship = [str(b.shippingAddress, 200), str(b.city, 80), str(b.state, 20), str(b.zip, 12)].filter(Boolean).join(', ');
  if (ship) lines.push('Ship to: ' + ship);
  items.forEach((it, i) => {
    const sizes = it.sizes && typeof it.sizes === 'object' ? Object.entries(it.sizes).filter(([, v]) => parseInt(v, 10) > 0).map(([k, v]) => `${str(k, 4)}:${parseInt(v, 10)}`).join(' ') : '';
    lines.push([`Item ${i + 1}: ${parseInt(it.quantity, 10)} × ${str(it.category, 80)}`, str(it.description, 300), str(it.color, 120) && 'Colors: ' + str(it.color, 120), sizes && 'Sizes: ' + sizes,
      str(it.decoration, 60) && 'Decoration: ' + str(it.decoration, 60), str(it.decorationNotes, 300), str(it.targetPrice, 20) && 'Target unit price: ' + str(it.targetPrice, 20)].filter(Boolean).join(' · '));
  });
  if (str(b.notes, 2000)) lines.push('Notes: ' + str(b.notes, 2000));

  insertRow('leads', crypto.randomUUID(), clean('leads', { company, contact, email, phone, interest: hit ? hit[1] : 'Other', qty, budget, source: 'Order form', status: 'New', notes: lines.join('\n'), inHand, createdAt: Date.now() }), 'Order form');
  res.json({ ok: true });
});

/* ---------- everything below needs a signed-in user or a bot key ---------- */
app.use('/api', (req, res, next) => {
  req.user = currentActor(req);
  if (!req.user) return res.status(401).json({ error: bearerToken(req) !== null ? 'Invalid API key.' : 'Sign in to continue.' });
  next();
});
// Keys can read and write leads and deals. They cannot manage people, keys, passwords, or the AI budget.
const sessionOnly = (req, res, next) => (req.user.kind === 'key' ? res.status(403).json({ error: 'API keys cannot do that.' }) : next());
const adminOnly = (req, res, next) => {
  if (req.user.kind === 'key') return res.status(403).json({ error: 'API keys cannot do that.' });
  return req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Only an admin can do that.' });
};
const denyScope = (req, res, scope) => {
  if (req.user.kind === 'key' && !req.user.scopes.includes(scope)) {
    res.status(403).json({ error: 'This key does not have permission for that.' });
    return true;
  }
  return false;
};

app.post('/api/logout', sessionOnly, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(cookies(req).sid || ''));
  setSession(res, '', 0);
  res.json({ ok: true });
});
app.get('/api/me', (req, res) => {
  if (req.user.kind === 'key') return res.json({ user: { id: req.user.id, name: req.user.name, role: 'bot', scopes: req.user.scopes }, ai: false });
  res.json({ user: { id: req.user.id, email: req.user.email, name: req.user.name, role: req.user.role }, ai: !!process.env.ANTHROPIC_API_KEY });
});

app.post('/api/password', sessionOnly, (req, res) => {
  const cur = String((req.body && req.body.current) || ''), next = String((req.body && req.body.next) || '');
  const row = db.prepare('SELECT pass_hash FROM users WHERE id = ?').get(req.user.id);
  if (!checkPassword(cur, row.pass_hash)) return res.status(400).json({ error: 'Your current password is not right.' });
  if (next.length < 10) return res.status(400).json({ error: 'Use at least 10 characters for the new password.' });
  db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(next), req.user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(req.user.id, sha(cookies(req).sid || ''));
  res.json({ ok: true });
});

app.get('/api/users', adminOnly, (req, res) => res.json({ rows: db.prepare('SELECT id, email, name, role FROM users ORDER BY created_at').all() }));
app.post('/api/users', adminOnly, (req, res) => {
  const email = str(req.body && req.body.email, 200).toLowerCase(), password = String((req.body && req.body.password) || '');
  if (!validEmail(email)) return res.status(400).json({ error: 'Enter a valid email.' });
  if (password.length < 10) return res.status(400).json({ error: 'Use at least 10 characters for the password.' });
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) return res.status(400).json({ error: 'That email already has an account.' });
  res.json({ id: createUser(email, req.body.name, password, req.body.role) });
});
app.delete('/api/users/:id', adminOnly, (req, res) => {
  if (req.params.id === req.user.id) return res.status(400).json({ error: 'You cannot remove your own account.' });
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  db.prepare("UPDATE leads SET owner_user_id = '' WHERE owner_user_id = ?").run(req.params.id);
  db.prepare("UPDATE deals SET owner_user_id = '' WHERE owner_user_id = ?").run(req.params.id);
  res.json({ ok: true });
});

app.get('/api/keys', adminOnly, (req, res) => {
  res.json({ rows: db.prepare('SELECT id, name, key_prefix, scopes, created_at, last_used_at, revoked_at FROM api_keys ORDER BY created_at DESC').all().map(publicKey) });
});
app.post('/api/keys', adminOnly, (req, res) => {
  const name = str(req.body && req.body.name, 80);
  if (!name) return res.status(400).json({ error: 'Name the key, for example the bot it belongs to.' });
  if (db.prepare('SELECT 1 FROM api_keys WHERE lower(name) = lower(?) AND revoked_at IS NULL').get(name)) return res.status(400).json({ error: 'An active key already uses that name.' });
  const parsed = parseScopes(req.body ? req.body.scopes : undefined);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const secret = 'swg_' + crypto.randomBytes(32).toString('base64url');
  const id = crypto.randomUUID();
  const prefix = secret.slice(0, 12);
  const createdAt = Date.now();
  db.prepare('INSERT INTO api_keys (id, name, key_hash, key_prefix, scopes, created_at, created_by) VALUES (?,?,?,?,?,?,?)')
    .run(id, name, sha(secret), prefix, parsed.scopes.join(','), createdAt, req.user.id);
  res.json({ id, name, key: secret, prefix, scopes: parsed.scopes, createdAt });
});
app.delete('/api/keys/:id', adminOnly, (req, res) => {
  const row = db.prepare('SELECT id, revoked_at FROM api_keys WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'That key does not exist.' });
  if (!row.revoked_at) db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(Date.now(), row.id);
  res.json({ ok: true });
});

/* ---------- leads and deals ---------- */
function clean(table, body, partial) {
  const out = {};
  for (const [k, t] of Object.entries(SPEC[table])) {
    if (partial && !(k in body)) continue;
    const v = body[k];
    if (t === 's') out[k] = str(v, 300);
    else if (t === 't') out[k] = str(v, 8000);
    else if (t === 'i') out[k] = Math.min(5, Math.max(0, parseInt(v, 10) || 0));
    else out[k] = Number.isFinite(+v) && +v > 0 ? +v : 0;
  }
  return out;
}
function ownerError(data) {
  if (!data.ownerUserId) return '';
  if (!validId(data.ownerUserId) || !db.prepare('SELECT 1 FROM users WHERE id = ?').get(data.ownerUserId)) return 'That owner is not a team member.';
  return '';
}
function insertRow(table, id, data, by) {
  const prev = db.prepare(`SELECT created_by FROM ${table} WHERE id = ?`).get(id);
  const createdBy = prev && prev.created_by ? prev.created_by : (by || '');
  const keys = Object.keys(SPEC[table]);
  db.prepare(`INSERT OR REPLACE INTO ${table} (id, ${keys.map(snake).join(', ')}, created_by, updated_by, updated_at) VALUES (?, ${keys.map(() => '?').join(', ')}, ?, ?, ?)`)
    .run(id, ...keys.map(k => data[k]), createdBy, by || '', Date.now());
}
function toDoc(table, row) {
  const out = { id: row.id };
  for (const [k, t] of Object.entries(SPEC[table])) {
    const v = row[snake(k)];
    out[k] = v == null && (t === 's' || t === 't') ? '' : v;
  }
  out.createdBy = row.created_by || '';
  out.updatedBy = row.updated_by || '';
  return out;
}
const validId = id => /^[A-Za-z0-9_-]{1,100}$/.test(id);
/* ---------- AI drafting (only when ANTHROPIC_API_KEY is set) ---------- */
let anthropic = null;
app.post('/api/ai', sessionOnly, async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'AI features are not configured.' });
  if (limited('ai:' + req.user.id, 40, 60 * 60 * 1000)) return res.status(429).json({ error: 'Too many requests. Wait a little and try again.' });
  const prompt = String((req.body && req.body.prompt) || '');
  if (!prompt || prompt.length > 60000) return res.status(400).json({ error: 'Bad prompt.' });
  try {
    if (!anthropic) { const Anthropic = require('@anthropic-ai/sdk'); anthropic = new (Anthropic.default || Anthropic)(); }
    const msg = await anthropic.beta.messages.create({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: 'You write for Swaggeroo, a promotional products and branded merchandise company. Reply in plain text only.',
      messages: [{ role: 'user', content: prompt }],
    });
    if (msg.stop_reason === 'refusal') return res.status(422).json({ error: 'The assistant declined this request.' });
    res.json({ text: msg.content.filter(b => b.type === 'text').map(b => b.text).join('').trim() });
  } catch (e) {
    console.error('AI request failed:', e && e.status, e && e.message);
    res.status(e && e.status === 429 ? 429 : 502).json({ error: 'The assistant could not answer right now.' });
  }
});
app.param('table', (req, res, next, table) => (Object.prototype.hasOwnProperty.call(SPEC, table) ? next() : res.status(404).json({ error: 'Not found.' })));

app.get('/api/:table', (req, res) => {
  if (denyScope(req, res, 'read')) return;
  const t = req.params.table;
  res.json({ rows: db.prepare(`SELECT * FROM ${t} ORDER BY created_at DESC`).all().map(r => toDoc(t, r)) });
});
app.post('/api/:table', (req, res) => {
  const t = req.params.table;
  if (denyScope(req, res, t === 'leads' ? 'leads:write' : 'deals:write')) return;
  const data = clean(t, req.body || {});
  if (!data.company) return res.status(400).json({ error: 'Company is required.' });
  const who = ownerError(data);
  if (who) return res.status(400).json({ error: who });
  if (!data.createdAt) data.createdAt = Date.now();
  if (t === 'deals' && !data.stageAt) data.stageAt = Date.now();
  const id = crypto.randomUUID();
  insertRow(t, id, data, actorLabel(req.user));
  res.json({ id });
});
app.put('/api/:table/:id', (req, res) => {
  const t = req.params.table;
  if (denyScope(req, res, t === 'leads' ? 'leads:write' : 'deals:write')) return;
  const data = clean(t, req.body || {});
  if (!validId(req.params.id)) return res.status(400).json({ error: 'Bad id.' });
  if (!data.company) return res.status(400).json({ error: 'Company is required.' });
  const who = ownerError(data);
  if (who) return res.status(400).json({ error: who });
  insertRow(t, req.params.id, data, actorLabel(req.user));
  res.json({ ok: true });
});
app.patch('/api/:table/:id', (req, res) => {
  const t = req.params.table;
  if (denyScope(req, res, t === 'leads' ? 'leads:write' : 'deals:write')) return;
  const data = clean(t, req.body || {}, true);
  if (t === 'deals' && Object.prototype.hasOwnProperty.call(data, 'stage') && !Object.prototype.hasOwnProperty.call(req.body || {}, 'stageAt')) data.stageAt = Date.now();
  const keys = Object.keys(data);
  if (!keys.length) return res.status(400).json({ error: 'Nothing to change.' });
  const who = ownerError(data);
  if (who) return res.status(400).json({ error: who });
  const r = db.prepare(`UPDATE ${t} SET ${keys.map(k => snake(k) + ' = ?').join(', ')}, updated_by = ?, updated_at = ? WHERE id = ?`).run(...keys.map(k => data[k]), actorLabel(req.user), Date.now(), req.params.id);
  if (!r.changes) return res.status(404).json({ error: 'That record no longer exists.' });
  res.json({ ok: true });
});
app.delete('/api/:table/:id', (req, res) => {
  const t = req.params.table;
  if (denyScope(req, res, t === 'leads' ? 'leads:write' : 'deals:write')) return;
  db.prepare(`DELETE FROM ${t} WHERE id = ?`).run(req.params.id);
  res.json({ ok: true });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

/* ---------- pages ---------- */
const PUB = path.join(__dirname, 'public');
const SHELL = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
  '<style>:root{color-scheme:dark}body{margin:0;font:14px system-ui,sans-serif}img{max-width:100%}[hidden]{display:none!important}</style></head><body><script src="/adapter.js"></script>';
const crmPage = () => SHELL + fs.readFileSync(path.join(__dirname, 'Swaggeroo_CRM.html'), 'utf8') + '</body></html>';
let crmCache = null;

app.get('/', (req, res) => {
  if (!currentUser(req)) return res.redirect('/login');
  if (!crmCache || !PROD) crmCache = crmPage();
  res.type('html').send(crmCache);
});
app.get('/login', (req, res) => (currentUser(req) ? res.redirect('/') : res.sendFile(path.join(PUB, 'login.html'))));
app.get('/order', (req, res) => res.sendFile(path.join(PUB, 'order.html')));
app.use(express.static(PUB, { index: false, extensions: [] }));
app.use((req, res) => res.status(404).type('text').send('Not found'));

if (require.main === module) app.listen(PORT, () => console.log(`Swaggeroo CRM running on port ${PORT}`));
module.exports = { app, db, ensureColumn, migrate };
