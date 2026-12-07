'use strict';
// Dienst- und Aufgabenplan für die Assistenz.
// Keine externen Pakete nötig: nur Node.js (ab Version 22.13) mit eingebauter SQLite-Datenbank.

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'app.db');
const TZ = 'Europe/Berlin';
const SESSION_DAYS = 30;

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','assistant')),
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  flash TEXT,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shifts (
  id INTEGER PRIMARY KEY,
  date TEXT NOT NULL,
  start TEXT NOT NULL,
  "end" TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS shifts_date ON shifts(date);
CREATE TABLE IF NOT EXISTS task_defs (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL CHECK (unit IN ('days','weeks','months')),
  every INTEGER NOT NULL CHECK (every > 0),
  next_due TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  def_id INTEGER REFERENCES task_defs(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  due TEXT NOT NULL,
  assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL,
  manual INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  done_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  done_at TEXT,
  remark TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status, due);
CREATE TABLE IF NOT EXISTS time_log (
  id INTEGER PRIMARY KEY,
  shift_id INTEGER NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  at TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('wunsch','tausch')),
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date TEXT,
  wish TEXT,
  shift_id INTEGER REFERENCES shifts(id) ON DELETE SET NULL,
  counter_shift_id INTEGER REFERENCES shifts(id) ON DELETE SET NULL,
  colleague_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  reply TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  decided_at TEXT
);
`);
{
  const have = db.prepare('PRAGMA table_info(shifts)').all().map((c) => c.name);
  for (const [n, def] of [['act_start', 'TEXT'], ['act_end', 'TEXT'], ['pause_min', 'INTEGER NOT NULL DEFAULT 0'], ['bereit_min', 'INTEGER NOT NULL DEFAULT 0'], ['time_note', "TEXT NOT NULL DEFAULT ''"], ['confirmed', 'INTEGER NOT NULL DEFAULT 0']]) {
    if (!have.includes(n)) db.exec(`ALTER TABLE shifts ADD COLUMN ${n} ${def}`);
  }
}

// ---------- Datum ----------
function today() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function nowText() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: TZ, dateStyle: 'short', timeStyle: 'short' }).format(new Date());
}
const parseDate = (d) => { const [y, m, dd] = d.split('-').map(Number); return new Date(Date.UTC(y, m - 1, dd, 12)); };
const fmtDate = (dt) => dt.toISOString().slice(0, 10);
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(parseDate(s).getTime()) && fmtDate(parseDate(s)) === s;
const isTime = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
function addDays(d, n) { const x = parseDate(d); x.setUTCDate(x.getUTCDate() + n); return fmtDate(x); }
function addMonths(d, n) {
  const [y, m, dd] = d.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1, 12));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0, 12)).getUTCDate();
  t.setUTCDate(Math.min(dd, last));
  return fmtDate(t);
}
function addInterval(d, unit, every) {
  if (unit === 'days') return addDays(d, every);
  if (unit === 'weeks') return addDays(d, 7 * every);
  return addMonths(d, every);
}
const shiftTime = (s) => `${s.start} bis ${s.end} Uhr${s.end <= s.start ? ' am Folgetag' : ''}`;
const deDate = (d) => d.split('-').reverse().join('.');
const weekdayShort = (d) => new Intl.DateTimeFormat('de-DE', { weekday: 'short', timeZone: 'UTC' }).format(parseDate(d));
const weekdayLong = (d) => new Intl.DateTimeFormat('de-DE', { weekday: 'long', timeZone: 'UTC' }).format(parseDate(d));
const fullDate = (d) => `${weekdayShort(d)}, ${deDate(d)}`;
const UNIT_TEXT = { days: ['Tag', 'Tage'], weeks: ['Woche', 'Wochen'], months: ['Monat', 'Monate'] };
const intervalText = (every, unit) => `alle ${every} ${UNIT_TEXT[unit][every === 1 ? 0 : 1]}`;

// ---------- Hilfsfunktionen ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clean = (s, max = 500) => String(s ?? '').replace(/\r/g, '').trim().slice(0, max);

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 64);
  return `s1$${salt.toString('hex')}$${h.toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [v, saltHex, hashHex] = String(stored).split('$');
  if (v !== 's1') return false;
  const h = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64);
  const want = Buffer.from(hashHex, 'hex');
  return want.length === h.length && crypto.timingSafeEqual(h, want);
}
const passwordProblem = (pw) => (pw.length < 8 ? 'Das Passwort braucht mindestens 8 Zeichen.' : '');

// ---------- Zuweisung nach Dienstplan ----------
function assigneeFor(date) {
  const r = db.prepare(`SELECT s.user_id FROM shifts s JOIN users u ON u.id = s.user_id
    WHERE u.active = 1 AND u.role = 'assistant' AND s.date >= ? ORDER BY s.date, s.start, s.id LIMIT 1`).get(date);
  return r ? r.user_id : null;
}

function tick() {
  const t = today();
  const defs = db.prepare(`SELECT * FROM task_defs WHERE active = 1 AND next_due <= ?
    AND NOT EXISTS (SELECT 1 FROM tasks WHERE def_id = task_defs.id AND status = 'open')`).all(t);
  for (const d of defs) {
    db.prepare('INSERT INTO tasks (def_id, title, note, due, assigned_to) VALUES (?, ?, ?, ?, ?)')
      .run(d.id, d.title, d.note, d.next_due, assigneeFor(d.next_due));
  }
  const open = db.prepare("SELECT id, due, assigned_to FROM tasks WHERE status = 'open' AND manual = 0").all();
  for (const o of open) {
    const a = assigneeFor(o.due);
    if (a !== o.assigned_to) db.prepare('UPDATE tasks SET assigned_to = ? WHERE id = ?').run(a, o.id);
  }
}

function completeTask(task, userId, remark) {
  db.prepare("UPDATE tasks SET status = 'done', done_by = ?, done_at = ?, remark = ? WHERE id = ?")
    .run(userId, nowText(), remark, task.id);
  if (task.def_id) {
    const d = db.prepare('SELECT * FROM task_defs WHERE id = ?').get(task.def_id);
    if (d) db.prepare('UPDATE task_defs SET next_due = ? WHERE id = ?').run(addInterval(today(), d.unit, d.every), d.id);
  }
}

// ---------- Sitzungen ----------
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const csrf = crypto.randomBytes(16).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, csrf, expires) VALUES (?, ?, ?, ?)')
    .run(token, userId, csrf, Date.now() + SESSION_DAYS * 86400000);
  return token;
}
function getSession(req) {
  const token = parseCookies(req).sid;
  if (!token) return null;
  const s = db.prepare(`SELECT s.token, s.csrf, s.flash, s.expires, u.id AS uid, u.name, u.username, u.role, u.active
    FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`).get(token);
  if (!s || s.expires < Date.now() || !s.active) return null;
  return { token: s.token, csrf: s.csrf, flash: s.flash, user: { id: s.uid, name: s.name, username: s.username, role: s.role } };
}
const cookieHeader = (token, maxAge) => `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;

// ---------- Login-Bremse ----------
const fails = new Map();
function lockedOut(key) {
  const f = fails.get(key);
  return !!f && f.count >= 5 && Date.now() - f.last < 10 * 60000;
}
function registerFail(key) {
  const f = fails.get(key);
  if (!f || Date.now() - f.last > 10 * 60000) fails.set(key, { count: 1, last: Date.now() });
  else { f.count += 1; f.last = Date.now(); }
}

// ---------- HTML ----------
const CSS = `
:root{--fg:#1f2933;--bg:#eef1f5;--muted:#5b6672;--line:#c5ccd5;--accent:#1f5fa8;--accent-fg:#fff;--ok:#1b7a3d;--bad:#b3261e;--card:#fff;--bar:#243447;--zebra:#f6f8fa}
*{box-sizing:border-box}
body{margin:0;font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:var(--fg);background:var(--bg)}
a{color:var(--accent)}
:focus-visible{outline:2px solid #ff9f0a;outline-offset:1px}
.skip{position:absolute;left:-999px;top:0;background:#000;color:#fff;padding:.5rem .8rem;z-index:10}
.skip:focus{left:0}
header.site{background:var(--bar);color:#fff;padding:0 1rem;display:flex;flex-wrap:wrap;align-items:center;gap:0 1.25rem}
header.site strong{font-size:1rem;padding:.6rem 0}
header.site>span{font-size:.85rem;color:#c9d3de;margin-left:auto;order:3}
nav{order:2;flex:1 1 auto}
nav ul{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:0}
nav a{display:block;color:#dbe4ee;padding:.65rem .75rem;text-decoration:none;border-bottom:3px solid transparent}
nav a:hover{background:#2f445a;color:#fff}
nav a[aria-current=page]{color:#fff;font-weight:600;border-bottom-color:#6bb0f5}
nav form{display:inline;margin:0}
nav button{background:transparent;color:#dbe4ee;border:0;border-bottom:3px solid transparent;border-radius:0;padding:.65rem .75rem;font:inherit;min-height:0;margin:0;cursor:pointer;font-weight:400}
nav button:hover{background:#2f445a;color:#fff}
main{max-width:70rem;margin:0 auto;padding:1rem}
h1{font-size:1.35rem;margin:.25rem 0 .9rem;font-weight:600}
h2{font-size:1.1rem;margin:1.4rem 0 .5rem;font-weight:600}
h3{font-size:1rem;margin:0 0 .2rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:4px;padding:.75rem .9rem;margin:0 0 .75rem}
.meta{color:var(--muted);margin:.1rem 0}
.hint{border-left:4px solid var(--accent);padding:.2rem .6rem;margin:.4rem 0;background:#fff}
label{display:block;font-weight:600;margin:.55rem 0 .2rem;font-size:.9rem}
input[type=text],input[type=password],input[type=date],input[type=datetime-local],input[type=time],input[type=number],select,textarea{width:100%;max-width:26rem;font:inherit;padding:.3rem .45rem;border:1px solid #8a95a1;border-radius:3px;background:#fff;color:var(--fg);min-height:2rem}
textarea{min-height:4rem}
input[type=file]{font:inherit;max-width:100%}
.row{display:flex;flex-wrap:wrap;gap:.75rem}
.row>div{flex:1 1 10rem}
.row input,.row select{max-width:none}
fieldset{border:1px solid var(--line);border-radius:4px;margin:.6rem 0;padding:.4rem .75rem;background:#fff}
legend{font-weight:600;padding:0 .3rem}
.check label{display:inline-flex;align-items:center;gap:.35rem;font-weight:400;margin:.2rem .9rem .2rem 0}
.check input{width:1.05rem;height:1.05rem}
button,.btn{font:inherit;font-weight:600;border:1px solid var(--accent);background:var(--accent);color:var(--accent-fg);border-radius:3px;padding:.3rem .85rem;min-height:2rem;cursor:pointer;margin:.4rem .4rem 0 0;text-decoration:none;display:inline-block}
button:hover,.btn:hover{filter:brightness(1.1)}
button.secondary,.btn.secondary{background:#fff;color:var(--accent)}
button.danger{background:#fff;color:var(--bad);border-color:var(--bad)}
button.good{background:var(--ok);border-color:var(--ok)}
.flash{padding:.5rem .75rem;border-radius:3px;margin:0 0 .75rem;border:1px solid var(--ok);background:#e6f4ea}
.flash.error{border-color:var(--bad);background:#fbe9e7}
.tag{display:inline-block;border:1px solid var(--line);border-radius:10px;padding:0 .5rem;background:#fff;font-size:.85rem}
.late{color:var(--bad);font-weight:700}
.pager{display:flex;gap:.75rem;align-items:center;flex-wrap:wrap;margin:0 0 .5rem}
.pager .btn{margin:0}
table{border-collapse:collapse;width:100%;background:#fff;border:1px solid var(--line)}
th,td{text-align:left;border-bottom:1px solid var(--line);padding:.35rem .5rem;vertical-align:top}
th{background:#e3e8ee;font-weight:600;font-size:.85rem}
tbody tr:nth-child(even){background:var(--zebra)}
td select,td input[type=time],td input[type=text],td input[type=number],td input[type=datetime-local]{max-width:none;min-width:5rem}
td button{margin:0 .3rem 0 0}
details{background:#fff;border:1px solid var(--line);border-radius:4px;margin:0 0 .4rem;padding:.3rem .7rem}
summary{cursor:pointer;padding:.2rem 0}
pre.ocr{white-space:pre-wrap;background:#fff;border:1px solid var(--line);padding:.5rem;border-radius:3px;max-height:20rem;overflow:auto}
@media (prefers-color-scheme:dark){:root{--fg:#e6e9ed;--bg:#14181c;--muted:#a9b3bd;--line:#3a444e;--accent:#7db7f0;--accent-fg:#06233f;--ok:#6fd39a;--bad:#ff8f8f;--card:#1d2227;--bar:#0f1a26;--zebra:#1a1f24}
input[type=text],input[type=password],input[type=date],input[type=datetime-local],input[type=time],input[type=number],select,textarea,.hint,.tag,button.secondary,.btn.secondary,button.danger,fieldset,details,table,pre.ocr{background:#14181c;color:var(--fg)}
th{background:#262d34}
.flash{background:#14291d}.flash.error{background:#341616}}
`;

function layout(ctx, title, body, current) {
  const u = ctx.session && ctx.session.user;
  const items = [];
  if (u) {
    if (u.role === 'admin') {
      const n = db.prepare("SELECT COUNT(*) AS n FROM requests WHERE status IN ('offen','leon')").get().n;
      items.push(['/', 'Aufgaben'], ['/wiederkehrend', 'Wiederkehrend'], ['/dienstplan', 'Dienstplan'], ['/zeiten', 'Zeiten'], ['/anfragen', n ? `Anfragen (${n})` : 'Anfragen'], ['/ocr', 'Einlesen'], ['/assistenz', 'Assistenz']);
    } else {
      const n = db.prepare("SELECT COUNT(*) AS n FROM requests WHERE status = 'kollege' AND colleague_id = ?").get(u.id).n;
      items.push(['/', 'Meine Aufgaben'], ['/zeiten', 'Meine Zeiten'], ['/dienstplan', 'Dienstplan'], ['/anfragen', n ? `Wünsche und Tausch (${n})` : 'Wünsche und Tausch'], ['/ocr', 'Einlesen']);
    }
    items.push(['/konto', 'Mein Konto']);
  }
  const nav = u ? `<nav aria-label="Hauptmenü"><ul>${items.map(([h, t]) =>
    `<li><a href="${h}"${h === current ? ' aria-current="page"' : ''}>${esc(t)}</a></li>`).join('')}
    <li><form method="post" action="/abmelden"><input type="hidden" name="csrf" value="${esc(ctx.session.csrf)}"><button type="submit">Abmelden</button></form></li></ul></nav>` : '';
  let flash = '';
  if (ctx.flash) {
    const [kind, ...rest] = ctx.flash.split('|');
    flash = `<div class="flash${kind === 'error' ? ' error' : ''}" role="${kind === 'error' ? 'alert' : 'status'}">${esc(rest.join('|'))}</div>`;
  }
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} – Aufgabenplan</title><style>${CSS}</style></head><body>
<a class="skip" href="#inhalt">Zum Inhalt springen</a>
<header class="site"><strong>Aufgabenplan</strong>${u ? ` <span>· angemeldet als ${esc(u.name)}</span>` : ''}${nav}</header>
<main id="inhalt" tabindex="-1">${flash}<h1>${esc(title)}</h1>${body}</main></body></html>`;
}
const csrfField = (ctx) => `<input type="hidden" name="csrf" value="${esc(ctx.session.csrf)}">`;
const userOptions = (selected, extra = '') => {
  const users = db.prepare("SELECT id, name FROM users WHERE role = 'assistant' AND active = 1 ORDER BY name").all();
  return extra + users.map((u) => `<option value="${u.id}"${String(selected) === String(u.id) ? ' selected' : ''}>${esc(u.name)}</option>`).join('');
};

// ---------- Antworten ----------
const SEC_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};
function sendHtml(res, html, status = 200, extra = {}) {
  res.writeHead(status, { ...SEC_HEADERS, ...extra });
  res.end(html);
}
function redirect(res, loc, extra = {}) {
  res.writeHead(303, { Location: loc, 'Cache-Control': 'no-store', ...extra });
  res.end();
}
function setFlash(ctx, kind, text) {
  if (ctx.session) db.prepare('UPDATE sessions SET flash = ? WHERE token = ?').run(`${kind}|${text}`, ctx.session.token);
}

// ---------- Seiten ----------
const routes = [];
const route = (method, pattern, opts, handler) => routes.push({ method, re: new RegExp(`^${pattern}$`), opts, handler });
// opts: { auth: true|false, admin: true|false }

function taskCardAdmin(ctx, t) {
  const late = t.due < today();
  const who = t.assigned_to ? db.prepare('SELECT name FROM users WHERE id = ?').get(t.assigned_to) : null;
  const auto = !t.manual;
  return `<article class="card"><h3>${esc(t.title)}</h3>
<p class="meta">Fällig: <span class="${late ? 'late' : ''}">${esc(fullDate(t.due))}${late ? ' (überfällig)' : ''}</span>
 · Zuständig: <strong>${esc(who ? who.name : 'noch niemand (kein Dienst im Plan)')}</strong>
 · <span class="tag">${auto ? 'nach Dienstplan' : 'von dir festgelegt'}</span>${t.def_id ? ' · <span class="tag">wiederkehrend</span>' : ''}</p>
<form method="post" action="/aufgaben/${t.id}/speichern">${csrfField(ctx)}
<div class="row"><div><label for="zu${t.id}">Zuweisen an</label>
<select id="zu${t.id}" name="assigned">${userOptions(t.manual ? t.assigned_to : '', '<option value="auto">Automatisch nach Dienstplan</option>')}</select></div>
<div><label for="hi${t.id}">Hinweis für die Assistenz</label><input type="text" id="hi${t.id}" name="note" value="${esc(t.note)}" maxlength="500"></div></div>
<button type="submit">Speichern</button>
<button type="submit" class="good" formaction="/aufgaben/${t.id}/erledigt">Als erledigt markieren</button>
<button type="submit" class="danger" formaction="/aufgaben/${t.id}/loeschen">${t.def_id ? 'Diesmal überspringen' : 'Löschen'}</button>
</form></article>`;
}

route('GET', '/', { auth: true }, (ctx, req, res) => {
  const u = ctx.session.user;
  if (u.role === 'admin') return adminTasks(ctx, res);
  const mine = db.prepare("SELECT * FROM tasks WHERE status = 'open' AND assigned_to = ? ORDER BY due, id").all(u.id);
  const t = today();
  const next = db.prepare('SELECT * FROM shifts WHERE user_id = ? AND date >= ? ORDER BY date, start LIMIT 5').all(u.id, t);
  const doneList = db.prepare("SELECT * FROM tasks WHERE status = 'done' AND done_by = ? ORDER BY id DESC LIMIT 8").all(u.id);
  let body = stampCard(ctx, u) + '<h2>Offene Aufgaben für dich</h2>';
  if (!mine.length) body += '<p>Im Moment ist nichts für dich offen.</p>';
  for (const k of mine) {
    const late = k.due < t;
    body += `<article class="card"><h3>${esc(k.title)}</h3>
<p class="meta">Fällig: <span class="${late ? 'late' : ''}">${esc(fullDate(k.due))}${late ? ' (überfällig)' : ''}</span></p>
${k.note ? `<p class="hint"><strong>Hinweis von Leon:</strong> ${esc(k.note)}</p>` : ''}
<form method="post" action="/aufgaben/${k.id}/erledigt">${csrfField(ctx)}
<label for="b${k.id}">Bemerkung (freiwillig)</label><textarea id="b${k.id}" name="remark" maxlength="500"></textarea>
<button type="submit" class="good">Erledigt</button></form></article>`;
  }
  body += '<h2>Deine nächsten Dienste</h2>';
  body += next.length ? `<ul>${next.map((s) => `<li>${esc(fullDate(s.date))}, ${esc(shiftTime(s))}${s.note ? ` (${esc(s.note)})` : ''}</li>`).join('')}</ul>` : '<p>Im Dienstplan stehen noch keine Dienste für dich.</p>';
  if (doneList.length) {
    body += '<h2>Zuletzt von dir erledigt</h2><ul>' + doneList.map((k) =>
      `<li>${esc(k.title)} – ${esc(k.done_at)}${k.remark ? `, Bemerkung: ${esc(k.remark)}` : ''}</li>`).join('') + '</ul>';
  }
  sendHtml(res, layout(ctx, `Hallo ${u.name}`, body, '/'));
});

function adminTasks(ctx, res) {
  const open = db.prepare("SELECT * FROM tasks WHERE status = 'open' ORDER BY due, id").all();
  const done = db.prepare(`SELECT t.*, u.name AS who FROM tasks t LEFT JOIN users u ON u.id = t.done_by
    WHERE t.status = 'done' ORDER BY t.id DESC LIMIT 15`).all();
  let body = '<h2>Offen</h2>';
  body += open.length ? open.map((t) => taskCardAdmin(ctx, t)).join('') : '<p>Keine offenen Aufgaben.</p>';
  body += `<h2>Einzelne Aufgabe hinzufügen</h2><form method="post" action="/aufgaben/neu" class="card">${csrfField(ctx)}
<label for="n-titel">Aufgabe</label><input type="text" id="n-titel" name="title" required maxlength="120">
<div class="row"><div><label for="n-due">Fällig am</label><input type="date" id="n-due" name="due" value="${today()}" required></div>
<div><label for="n-zu">Zuweisen an</label><select id="n-zu" name="assigned">${userOptions('', '<option value="auto">Automatisch nach Dienstplan</option>')}</select></div></div>
<label for="n-hinweis">Hinweis für die Assistenz (freiwillig)</label><input type="text" id="n-hinweis" name="note" maxlength="500">
<button type="submit">Hinzufügen</button></form>`;
  body += '<h2>Zuletzt erledigt</h2>';
  body += done.length ? done.map((t) => `<article class="card"><h3>${esc(t.title)}</h3>
<p class="meta">Erledigt von ${esc(t.who || 'unbekannt')} am ${esc(t.done_at || '')}</p>
${t.remark ? `<p class="hint"><strong>Bemerkung:</strong> ${esc(t.remark)}</p>` : ''}
<form method="post" action="/aufgaben/${t.id}/oeffnen">${csrfField(ctx)}<button type="submit" class="secondary">Wieder öffnen</button></form></article>`).join('') : '<p>Noch nichts erledigt.</p>';
  sendHtml(res, layout(ctx, 'Aufgaben', body, '/'));
}

function loadTask(id) { return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id); }

route('POST', '/aufgaben/neu', { auth: true, admin: true }, (ctx, req, res) => {
  const title = clean(ctx.form.get('title'), 120);
  const due = clean(ctx.form.get('due'), 10);
  const note = clean(ctx.form.get('note'));
  const asg = clean(ctx.form.get('assigned'), 10);
  if (!title || !isDate(due)) { setFlash(ctx, 'error', 'Bitte Aufgabe und ein gültiges Datum eintragen.'); return redirect(res, '/'); }
  let assigned = null; let manual = 0;
  if (asg !== 'auto' && /^\d+$/.test(asg) && db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'assistant' AND active = 1").get(Number(asg))) { assigned = Number(asg); manual = 1; }
  if (!manual) assigned = assigneeFor(due);
  db.prepare('INSERT INTO tasks (title, note, due, assigned_to, manual) VALUES (?, ?, ?, ?, ?)').run(title, note, due, assigned, manual);
  setFlash(ctx, 'ok', `„${title}“ wurde hinzugefügt.`);
  redirect(res, '/');
});

route('POST', '/aufgaben/(\\d+)/speichern', { auth: true, admin: true }, (ctx, req, res, m) => {
  const t = loadTask(Number(m[1]));
  if (!t) return redirect(res, '/');
  const asg = clean(ctx.form.get('assigned'), 10);
  const note = clean(ctx.form.get('note'));
  if (asg !== 'auto' && /^\d+$/.test(asg) && db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'assistant' AND active = 1").get(Number(asg))) {
    db.prepare('UPDATE tasks SET assigned_to = ?, manual = 1, note = ? WHERE id = ?').run(Number(asg), note, t.id);
  } else {
    db.prepare('UPDATE tasks SET assigned_to = ?, manual = 0, note = ? WHERE id = ?').run(assigneeFor(t.due), note, t.id);
  }
  setFlash(ctx, 'ok', 'Gespeichert.');
  redirect(res, '/');
});

route('POST', '/aufgaben/(\\d+)/erledigt', { auth: true }, (ctx, req, res, m) => {
  const t = loadTask(Number(m[1]));
  const u = ctx.session.user;
  if (!t || t.status !== 'open' || (u.role !== 'admin' && t.assigned_to !== u.id)) {
    setFlash(ctx, 'error', 'Diese Aufgabe ist nicht (mehr) offen oder nicht für dich.');
    return redirect(res, '/');
  }
  const remark = clean(ctx.form.get('remark'));
  completeTask(t, u.id, remark);
  setFlash(ctx, 'ok', `„${t.title}“ ist erledigt.`);
  redirect(res, '/');
});

route('POST', '/aufgaben/(\\d+)/oeffnen', { auth: true, admin: true }, (ctx, req, res, m) => {
  const t = loadTask(Number(m[1]));
  if (t && t.status === 'done') {
    const stillOpen = t.def_id && db.prepare("SELECT 1 FROM tasks WHERE def_id = ? AND status = 'open'").get(t.def_id);
    if (stillOpen) setFlash(ctx, 'error', 'Von dieser wiederkehrenden Aufgabe ist schon eine neue offen.');
    else {
      db.prepare("UPDATE tasks SET status = 'open', done_by = NULL, done_at = NULL WHERE id = ?").run(t.id);
      setFlash(ctx, 'ok', 'Die Aufgabe ist wieder offen.');
    }
  }
  redirect(res, '/');
});

route('POST', '/aufgaben/(\\d+)/loeschen', { auth: true, admin: true }, (ctx, req, res, m) => {
  const t = loadTask(Number(m[1]));
  if (t && t.status === 'open') {
    if (t.def_id) {
      const d = db.prepare('SELECT * FROM task_defs WHERE id = ?').get(t.def_id);
      if (d) db.prepare('UPDATE task_defs SET next_due = ? WHERE id = ?').run(addInterval(today(), d.unit, d.every), d.id);
    }
    db.prepare('DELETE FROM tasks WHERE id = ?').run(t.id);
    setFlash(ctx, 'ok', t.def_id ? 'Diesmal übersprungen. Die nächste Fälligkeit wurde neu berechnet.' : 'Gelöscht.');
  }
  redirect(res, '/');
});

// ----- Wiederkehrende Aufgaben -----
const unitSelect = (sel, name = 'unit') => `<select name="${name}" aria-label="Einheit">${['days', 'weeks', 'months'].map((u) =>
  `<option value="${u}"${sel === u ? ' selected' : ''}>${UNIT_TEXT[u][1]}</option>`).join('')}</select>`;

route('GET', '/wiederkehrend', { auth: true, admin: true }, (ctx, req, res) => {
  const defs = db.prepare('SELECT * FROM task_defs ORDER BY active DESC, title').all();
  let body = '<p>Diese Aufgaben kommen in festen Abständen wieder. Am Fälligkeitstag bekommt sie die Person, die laut Dienstplan an dem Tag Dienst hat. Ist an dem Tag niemand eingetragen, geht sie an den nächsten Dienst. Der nächste Termin richtet sich nach dem Tag, an dem die Aufgabe erledigt wurde.</p>';
  for (const d of defs) {
    body += `<article class="card"><h3>${esc(d.title)}${d.active ? '' : ' <span class="tag">pausiert</span>'}</h3>
<p class="meta">${esc(intervalText(d.every, d.unit))} · nächste Fälligkeit: ${esc(fullDate(d.next_due))}</p>
<form method="post" action="/wiederkehrend/${d.id}/speichern">${csrfField(ctx)}
<label for="t${d.id}">Aufgabe</label><input type="text" id="t${d.id}" name="title" value="${esc(d.title)}" required maxlength="120">
<div class="row"><div><label for="e${d.id}">Abstand: alle</label><input type="number" id="e${d.id}" name="every" min="1" max="60" value="${d.every}" required></div>
<div><label for="u${d.id}">Einheit</label>${unitSelect(d.unit).replace('<select', `<select id="u${d.id}"`)}</div>
<div><label for="f${d.id}">Nächste Fälligkeit</label><input type="date" id="f${d.id}" name="next_due" value="${esc(d.next_due)}" required></div></div>
<label for="h${d.id}">Hinweis für die Assistenz (freiwillig)</label><input type="text" id="h${d.id}" name="note" value="${esc(d.note)}" maxlength="500">
<div class="check"><label><input type="checkbox" name="active" value="1"${d.active ? ' checked' : ''}> Aktiv</label></div>
<button type="submit">Speichern</button>
<button type="submit" class="danger" formaction="/wiederkehrend/${d.id}/loeschen">Löschen</button></form></article>`;
  }
  body += `<h2>Neue wiederkehrende Aufgabe</h2><form method="post" action="/wiederkehrend/neu" class="card">${csrfField(ctx)}
<label for="w-titel">Aufgabe</label><input type="text" id="w-titel" name="title" required maxlength="120">
<div class="row"><div><label for="w-every">Abstand: alle</label><input type="number" id="w-every" name="every" min="1" max="60" value="3" required></div>
<div><label for="w-unit">Einheit</label>${unitSelect('months').replace('<select', '<select id="w-unit"')}</div>
<div><label for="w-due">Erste Fälligkeit</label><input type="date" id="w-due" name="next_due" value="${today()}" required></div></div>
<label for="w-note">Hinweis für die Assistenz (freiwillig)</label><input type="text" id="w-note" name="note" maxlength="500">
<button type="submit">Hinzufügen</button></form>`;
  sendHtml(res, layout(ctx, 'Wiederkehrende Aufgaben', body, '/wiederkehrend'));
});

function readDef(ctx) {
  const title = clean(ctx.form.get('title'), 120);
  const every = Number(ctx.form.get('every'));
  const unit = clean(ctx.form.get('unit'), 10);
  const next_due = clean(ctx.form.get('next_due'), 10);
  if (!title || !Number.isInteger(every) || every < 1 || every > 60 || !['days', 'weeks', 'months'].includes(unit) || !isDate(next_due)) return null;
  return { title, every, unit, next_due, note: clean(ctx.form.get('note')) };
}
route('POST', '/wiederkehrend/neu', { auth: true, admin: true }, (ctx, req, res) => {
  const d = readDef(ctx);
  if (!d) { setFlash(ctx, 'error', 'Bitte alle Felder korrekt ausfüllen.'); return redirect(res, '/wiederkehrend'); }
  db.prepare('INSERT INTO task_defs (title, note, unit, every, next_due) VALUES (?, ?, ?, ?, ?)').run(d.title, d.note, d.unit, d.every, d.next_due);
  setFlash(ctx, 'ok', `„${d.title}“ wurde angelegt.`);
  redirect(res, '/wiederkehrend');
});
route('POST', '/wiederkehrend/(\\d+)/speichern', { auth: true, admin: true }, (ctx, req, res, m) => {
  const d = readDef(ctx);
  if (!d) { setFlash(ctx, 'error', 'Bitte alle Felder korrekt ausfüllen.'); return redirect(res, '/wiederkehrend'); }
  const id = Number(m[1]);
  db.prepare('UPDATE task_defs SET title = ?, note = ?, unit = ?, every = ?, next_due = ?, active = ? WHERE id = ?')
    .run(d.title, d.note, d.unit, d.every, d.next_due, ctx.form.get('active') ? 1 : 0, id);
  db.prepare("UPDATE tasks SET title = ?, note = ? WHERE def_id = ? AND status = 'open'").run(d.title, d.note, id);
  setFlash(ctx, 'ok', 'Gespeichert.');
  redirect(res, '/wiederkehrend');
});
route('POST', '/wiederkehrend/(\\d+)/loeschen', { auth: true, admin: true }, (ctx, req, res, m) => {
  db.prepare('DELETE FROM task_defs WHERE id = ?').run(Number(m[1]));
  setFlash(ctx, 'ok', 'Gelöscht. Bereits angelegte Aufgaben bleiben bestehen.');
  redirect(res, '/wiederkehrend');
});

// ----- Dienstplan -----
route('GET', '/dienstplan', { auth: true }, (ctx, req, res) => {
  const q = new URL(req.url, 'http://x').searchParams.get('monat');
  if (ctx.session.user.role !== 'admin') {
    const month = monthOf(q);
    const first = `${month}-01`;
    const list = db.prepare('SELECT s.*, u.name FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.date >= ? AND s.date < ? ORDER BY s.date, s.start, s.id').all(first, addMonths(first, 1));
    let b = monthNav('/dienstplan', month);
    b += list.length ? `<ul>${list.map((s) => `<li${s.user_id === ctx.session.user.id ? ' style="font-weight:700"' : ''}>${esc(fullDate(s.date))}, ${esc(shiftTime(s))}: ${esc(s.name)}${s.user_id === ctx.session.user.id ? ' (du)' : ''}</li>`).join('')}</ul>` : '<p>In diesem Monat sind keine Dienste eingetragen.</p>';
    b += '<p><a href="/anfragen">Wunsch äußern oder Dienst tauschen</a></p>';
    return sendHtml(res, layout(ctx, 'Dienstplan', b, '/dienstplan'));
  }
  const t = today();
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(q || '') ? q : t.slice(0, 7);
  const first = `${month}-01`;
  const prev = addMonths(first, -1).slice(0, 7);
  const next = addMonths(first, 1).slice(0, 7);
  const monthName = new Intl.DateTimeFormat('de-DE', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(parseDate(first));
  const shifts = db.prepare(`SELECT s.*, u.name FROM shifts s JOIN users u ON u.id = s.user_id
    WHERE s.date >= ? AND s.date < ? ORDER BY s.date, s.start, s.id`).all(first, addMonths(first, 1));
  let body = `<nav class="pager" aria-label="Monat wechseln"><a class="btn secondary" href="/dienstplan?monat=${prev}">Vormonat</a><strong>${esc(monthName)}</strong><a class="btn secondary" href="/dienstplan?monat=${next}">Folgemonat</a></nav>`;
  body += '<h2>Dienste</h2>';
  if (!shifts.length) body += '<p>In diesem Monat sind keine Dienste eingetragen.</p>';
  if (shifts.length) {
    body += '<table><thead><tr><th>Datum</th><th>Assistenz</th><th>Beginn</th><th>Ende</th><th>Notiz</th><th>Aktion</th></tr></thead><tbody>';
    for (const s of shifts) {
      const f = `f${s.id}`;
      body += `<tr><td>${esc(fullDate(s.date))}<br><span class="meta">${esc(shiftTime(s))}</span>${s.act_start ? '<br><span class="tag">Zeiten erfasst</span>' : ''}</td>
<td><select form="${f}" id="p${s.id}" name="user_id" aria-label="Assistenz am ${esc(fullDate(s.date))}">${userOptions(s.user_id)}</select></td>
<td><input form="${f}" type="time" id="b${s.id}" name="start" value="${esc(s.start)}" required aria-label="Beginn am ${esc(fullDate(s.date))}"></td>
<td><input form="${f}" type="time" id="e${s.id}" name="end" value="${esc(s.end)}" required aria-label="Ende am ${esc(fullDate(s.date))}"></td>
<td><input form="${f}" type="text" id="n${s.id}" name="note" value="${esc(s.note)}" maxlength="120" aria-label="Notiz am ${esc(fullDate(s.date))}"></td>
<td><form id="${f}" method="post" action="/dienstplan/${s.id}/aendern">${csrfField(ctx)}<input type="hidden" name="monat" value="${month}">
<button type="submit">Speichern</button><button type="submit" class="danger" formaction="/dienstplan/${s.id}/loeschen">Löschen</button></form></td></tr>`;
    }
    body += '</tbody></table>';
  }
  if (shifts.length) {
    const st = shifts[0].start; const en = shifts[0].end;
    body += `<h2>Uhrzeiten aller Dienste im ${esc(monthName)} ändern</h2><form method="post" action="/dienstplan/zeiten" class="card">${csrfField(ctx)}<input type="hidden" name="monat" value="${month}">
<div class="row"><div><label for="z-start">Beginn</label><input type="time" id="z-start" name="start" value="${esc(st)}" required></div>
<div><label for="z-end">Ende</label><input type="time" id="z-end" name="end" value="${esc(en)}" required></div></div>
<p class="meta">Ist das Ende gleich oder früher als der Beginn, endet der Dienst am Folgetag (zum Beispiel 08:00 bis 08:00 für 24 Stunden).</p>
<button type="submit">Für alle Dienste im Monat übernehmen</button></form>`;
  }
  const wishes = db.prepare("SELECT r.*, u.name FROM requests r JOIN users u ON u.id = r.user_id WHERE r.kind = 'wunsch' AND r.date >= ? AND r.date < ? AND r.status != 'zurueck' ORDER BY r.date, r.id").all(first, addMonths(first, 1));
  if (wishes.length) {
    body += `<h2>Wünsche der Assistenz in diesem Monat</h2><ul>${wishes.map((w) => `<li>${esc(fullDate(w.date))}: ${esc(w.name)} möchte ${w.wish === 'frei' ? 'frei haben' : 'Dienst haben'}${w.note ? ` (${esc(w.note)})` : ''} – ${esc(REQ_STATUS[w.status])}</li>`).join('')}</ul><p><a href="/anfragen">Zu den Anfragen</a></p>`;
  }
  const days = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
  body += `<h2>Dienst eintragen</h2><form method="post" action="/dienstplan/neu" class="card">${csrfField(ctx)}<input type="hidden" name="monat" value="${month}">
<label for="d-user">Assistenz</label><select id="d-user" name="user_id" required>${userOptions('')}</select>
<div class="row"><div><label for="d-von">Von Datum</label><input type="date" id="d-von" name="from" value="${first <= t && t < addMonths(first, 1) ? t : first}" required></div>
<div><label for="d-bis">Bis Datum (leer lassen für einen einzelnen Tag)</label><input type="date" id="d-bis" name="to"></div></div>
<fieldset class="check"><legend>An diesen Wochentagen (nur bei einem Zeitraum wichtig)</legend>${days.map((n, i) =>
    `<label><input type="checkbox" name="wd" value="${i}" checked> ${n}</label>`).join('')}</fieldset>
<div class="row"><div><label for="d-start">Beginn</label><input type="time" id="d-start" name="start" value="08:00" required></div>
<div><label for="d-end">Ende</label><input type="time" id="d-end" name="end" value="08:00" required></div></div>
<p class="meta">Ein Dienst dauert 24 Stunden, wenn Ende und Beginn gleich sind. Das Ende liegt dann am Folgetag. Die Zeiten kannst du pro Dienst oder für den ganzen Monat später ändern.</p>
<label for="d-note">Notiz (freiwillig)</label><input type="text" id="d-note" name="note" maxlength="120">
<button type="submit">Eintragen</button></form>`;
  sendHtml(res, layout(ctx, 'Dienstplan', body, '/dienstplan'));
});
const monthBack = (ctx) => { const m = clean(ctx.form.get('monat'), 7); return /^\d{4}-\d{2}$/.test(m) ? `/dienstplan?monat=${m}` : '/dienstplan'; };
route('POST', '/dienstplan/neu', { auth: true, admin: true }, (ctx, req, res) => {
  const back = monthBack(ctx);
  const uid = Number(ctx.form.get('user_id'));
  const from = clean(ctx.form.get('from'), 10);
  const to = clean(ctx.form.get('to'), 10) || from;
  const start = clean(ctx.form.get('start'), 5);
  const end = clean(ctx.form.get('end'), 5);
  const wds = new Set(ctx.form.getAll('wd').map(Number));
  if (!db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'assistant' AND active = 1").get(uid) || !isDate(from) || !isDate(to) || to < from || !isTime(start) || !isTime(end) || addDays(from, 370) < to) {
    setFlash(ctx, 'error', 'Bitte Person, Datum (Bis nicht vor Von, höchstens ein Jahr) und Zeiten korrekt angeben.');
    return redirect(res, back);
  }
  let n = 0;
  db.exec('BEGIN');
  try {
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const wd = (parseDate(d).getUTCDay() + 6) % 7; // Montag = 0
      if (from !== to && !wds.has(wd)) continue;
      db.prepare('INSERT INTO shifts (date, start, "end", user_id, note) VALUES (?, ?, ?, ?, ?)').run(d, start, end, uid, clean(ctx.form.get('note'), 120));
      n += 1;
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  setFlash(ctx, n ? 'ok' : 'error', n ? `${n} ${n === 1 ? 'Dienst' : 'Dienste'} eingetragen.` : 'Im Zeitraum liegt kein ausgewählter Wochentag.');
  redirect(res, back);
});
route('POST', '/dienstplan/(\\d+)/aendern', { auth: true, admin: true }, (ctx, req, res, m) => {
  const id = Number(m[1]);
  const sh = db.prepare('SELECT * FROM shifts WHERE id = ?').get(id);
  const uid = Number(ctx.form.get('user_id'));
  const start = ctx.form.has('start') ? clean(ctx.form.get('start'), 5) : sh && sh.start;
  const end = ctx.form.has('end') ? clean(ctx.form.get('end'), 5) : sh && sh.end;
  const note = ctx.form.has('note') ? clean(ctx.form.get('note'), 120) : sh && sh.note;
  if (!sh || !isTime(start) || !isTime(end)) { setFlash(ctx, 'error', 'Bitte gültige Uhrzeiten angeben.'); return redirect(res, monthBack(ctx)); }
  const person = db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'assistant' AND active = 1").get(uid) ? uid : sh.user_id;
  db.prepare('UPDATE shifts SET user_id = ?, start = ?, "end" = ?, note = ? WHERE id = ?').run(person, start, end, note, id);
  setFlash(ctx, 'ok', 'Dienst gespeichert. Automatisch zugewiesene Aufgaben folgen dem Plan.');
  redirect(res, monthBack(ctx));
});
route('POST', '/dienstplan/zeiten', { auth: true, admin: true }, (ctx, req, res) => {
  const start = clean(ctx.form.get('start'), 5);
  const end = clean(ctx.form.get('end'), 5);
  const month = clean(ctx.form.get('monat'), 7);
  if (!isTime(start) || !isTime(end) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) { setFlash(ctx, 'error', 'Bitte gültige Uhrzeiten angeben.'); return redirect(res, monthBack(ctx)); }
  const first = `${month}-01`;
  const r = db.prepare('UPDATE shifts SET start = ?, "end" = ? WHERE date >= ? AND date < ?').run(start, end, first, addMonths(first, 1));
  setFlash(ctx, 'ok', `Uhrzeiten bei ${r.changes} ${r.changes === 1 ? 'Dienst' : 'Diensten'} geändert.`);
  redirect(res, monthBack(ctx));
});
route('POST', '/dienstplan/(\\d+)/loeschen', { auth: true, admin: true }, (ctx, req, res, m) => {
  const sh = db.prepare('SELECT act_start FROM shifts WHERE id = ?').get(Number(m[1]));
  if (sh && sh.act_start) { setFlash(ctx, 'error', 'Zu diesem Dienst gibt es schon erfasste Zeiten. Er kann nicht gelöscht werden.'); return redirect(res, monthBack(ctx)); }
  db.prepare('DELETE FROM shifts WHERE id = ?').run(Number(m[1]));
  setFlash(ctx, 'ok', 'Dienst gelöscht.');
  redirect(res, monthBack(ctx));
});

// ----- Assistenz-Konten -----
route('GET', '/assistenz', { auth: true, admin: true }, (ctx, req, res) => {
  const users = db.prepare("SELECT * FROM users WHERE role = 'assistant' ORDER BY active DESC, name").all();
  let body = users.length ? '' : '<p>Noch keine Assistenz angelegt.</p>';
  for (const u of users) {
    body += `<article class="card"><h3>${esc(u.name)}${u.active ? '' : ' <span class="tag">gesperrt</span>'}</h3>
<p class="meta">Benutzername: ${esc(u.username)}</p>
<form method="post" action="/assistenz/${u.id}/passwort">${csrfField(ctx)}
<label for="p${u.id}">Neues Passwort setzen (mindestens 8 Zeichen)</label><input type="password" id="p${u.id}" name="password" autocomplete="new-password" minlength="8" required>
<button type="submit">Passwort ändern</button></form>
<form method="post" action="/assistenz/${u.id}/${u.active ? 'sperren' : 'entsperren'}">${csrfField(ctx)}
<button type="submit" class="${u.active ? 'danger' : 'secondary'}">${u.active ? 'Konto sperren' : 'Konto wieder freigeben'}</button></form></article>`;
  }
  body += `<h2>Neues Konto anlegen</h2><form method="post" action="/assistenz/neu" class="card">${csrfField(ctx)}
<label for="a-name">Name (so erscheint er im Plan)</label><input type="text" id="a-name" name="name" required maxlength="60">
<label for="a-user">Benutzername zum Anmelden</label><input type="text" id="a-user" name="username" required maxlength="40" autocapitalize="none" autocomplete="off">
<label for="a-pw">Passwort (mindestens 8 Zeichen)</label><input type="password" id="a-pw" name="password" autocomplete="new-password" minlength="8" required>
<button type="submit">Konto anlegen</button></form>
<p class="meta">Gesperrte Konten können sich nicht mehr anmelden, ihre Dienste und Aufgaben bleiben im Verlauf erhalten.</p>`;
  sendHtml(res, layout(ctx, 'Assistenz', body, '/assistenz'));
});
route('POST', '/assistenz/neu', { auth: true, admin: true }, (ctx, req, res) => {
  const name = clean(ctx.form.get('name'), 60);
  const username = clean(ctx.form.get('username'), 40);
  const pw = String(ctx.form.get('password') || '');
  const problem = !name || !username ? 'Bitte Name und Benutzername angeben.' : passwordProblem(pw);
  if (problem) { setFlash(ctx, 'error', problem); return redirect(res, '/assistenz'); }
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) { setFlash(ctx, 'error', 'Diesen Benutzernamen gibt es schon.'); return redirect(res, '/assistenz'); }
  db.prepare("INSERT INTO users (name, username, pass, role) VALUES (?, ?, ?, 'assistant')").run(name, username, hashPassword(pw));
  setFlash(ctx, 'ok', `Konto für ${name} angelegt.`);
  redirect(res, '/assistenz');
});
route('POST', '/assistenz/(\\d+)/passwort', { auth: true, admin: true }, (ctx, req, res, m) => {
  const pw = String(ctx.form.get('password') || '');
  const p = passwordProblem(pw);
  if (p) setFlash(ctx, 'error', p);
  else {
    db.prepare("UPDATE users SET pass = ? WHERE id = ? AND role = 'assistant'").run(hashPassword(pw), Number(m[1]));
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(Number(m[1]));
    setFlash(ctx, 'ok', 'Passwort geändert. Die Person muss sich neu anmelden.');
  }
  redirect(res, '/assistenz');
});
route('POST', '/assistenz/(\\d+)/(sperren|entsperren)', { auth: true, admin: true }, (ctx, req, res, m) => {
  const id = Number(m[1]);
  db.prepare("UPDATE users SET active = ? WHERE id = ? AND role = 'assistant'").run(m[2] === 'sperren' ? 0 : 1, id);
  if (m[2] === 'sperren') db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  setFlash(ctx, 'ok', m[2] === 'sperren' ? 'Konto gesperrt.' : 'Konto freigegeben.');
  redirect(res, '/assistenz');
});

// ----- Eigenes Konto -----
route('GET', '/konto', { auth: true }, (ctx, req, res) => {
  const u = ctx.session.user;
  const body = `<p>Angemeldet als <strong>${esc(u.name)}</strong> (Benutzername: ${esc(u.username)}).</p>
<h2>Passwort ändern</h2><form method="post" action="/konto/passwort" class="card">${csrfField(ctx)}
<label for="k-alt">Altes Passwort</label><input type="password" id="k-alt" name="old" autocomplete="current-password" required>
<label for="k-neu">Neues Passwort (mindestens 8 Zeichen)</label><input type="password" id="k-neu" name="password" autocomplete="new-password" minlength="8" required>
<button type="submit">Passwort ändern</button></form>`;
  sendHtml(res, layout(ctx, 'Mein Konto', body, '/konto'));
});
route('POST', '/konto/passwort', { auth: true }, (ctx, req, res) => {
  const row = db.prepare('SELECT pass FROM users WHERE id = ?').get(ctx.session.user.id);
  const np = String(ctx.form.get('password') || '');
  if (!checkPassword(String(ctx.form.get('old') || ''), row.pass)) setFlash(ctx, 'error', 'Das alte Passwort stimmt nicht.');
  else if (passwordProblem(np)) setFlash(ctx, 'error', passwordProblem(np));
  else { db.prepare('UPDATE users SET pass = ? WHERE id = ?').run(hashPassword(np), ctx.session.user.id); setFlash(ctx, 'ok', 'Passwort geändert.'); }
  redirect(res, '/konto');
});

// ----- Anmelden, Abmelden, Einrichtung -----
function loginPage(ctx, error = '') {
  return layout(ctx, 'Anmelden', `${error ? `<div class="flash error" role="alert">${esc(error)}</div>` : ''}
<form method="post" action="/anmelden" class="card">
<label for="l-user">Benutzername</label><input type="text" id="l-user" name="username" autocomplete="username" autocapitalize="none" required autofocus>
<label for="l-pw">Passwort</label><input type="password" id="l-pw" name="password" autocomplete="current-password" required>
<button type="submit">Anmelden</button></form>`, '');
}
route('GET', '/anmelden', { auth: false }, (ctx, req, res) => {
  if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) return redirect(res, '/einrichten');
  if (ctx.session) return redirect(res, '/');
  sendHtml(res, loginPage(ctx));
});
route('POST', '/anmelden', { auth: false, noCsrf: true }, (ctx, req, res) => {
  const username = clean(ctx.form.get('username'), 40);
  const key = `${req.socket.remoteAddress}|${username.toLowerCase()}`;
  if (lockedOut(key)) return sendHtml(res, loginPage(ctx, 'Zu viele Versuche. Bitte in zehn Minuten noch einmal probieren.'), 429);
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  const ok = u && u.active && checkPassword(String(ctx.form.get('password') || ''), u.pass);
  if (!ok) {
    registerFail(key);
    if (!u) crypto.scryptSync('x', 'y', 64); // ähnliche Rechenzeit
    return sendHtml(res, loginPage(ctx, 'Benutzername oder Passwort stimmt nicht.'), 401);
  }
  fails.delete(key);
  db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
  redirect(res, '/', { 'Set-Cookie': cookieHeader(createSession(u.id), SESSION_DAYS * 86400) });
});
route('POST', '/abmelden', { auth: true }, (ctx, req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(ctx.session.token);
  redirect(res, '/anmelden', { 'Set-Cookie': cookieHeader('', 0) });
});

route('GET', '/einrichten', { auth: false }, (ctx, req, res) => {
  if (db.prepare('SELECT 1 FROM users LIMIT 1').get()) return redirect(res, '/anmelden');
  sendHtml(res, layout(ctx, 'Einrichten', `<p>Lege das Konto für dich als Verwalter an. Mit diesem Konto kannst du später die Assistenz anlegen.</p>
<form method="post" action="/einrichten" class="card">
<label for="e-name">Dein Name</label><input type="text" id="e-name" name="name" required maxlength="60">
<label for="e-user">Benutzername</label><input type="text" id="e-user" name="username" required maxlength="40" autocapitalize="none" autocomplete="username">
<label for="e-pw">Passwort (mindestens 8 Zeichen)</label><input type="password" id="e-pw" name="password" autocomplete="new-password" minlength="8" required>
<label for="e-pw2">Passwort wiederholen</label><input type="password" id="e-pw2" name="password2" autocomplete="new-password" minlength="8" required>
<button type="submit">Konto anlegen</button></form>`, ''));
});
route('POST', '/einrichten', { auth: false, noCsrf: true }, (ctx, req, res) => {
  if (db.prepare('SELECT 1 FROM users LIMIT 1').get()) return redirect(res, '/anmelden');
  const name = clean(ctx.form.get('name'), 60);
  const username = clean(ctx.form.get('username'), 40);
  const pw = String(ctx.form.get('password') || '');
  const problem = !name || !username ? 'Bitte Name und Benutzername angeben.' : pw !== String(ctx.form.get('password2') || '') ? 'Die beiden Passwörter sind verschieden.' : passwordProblem(pw);
  if (problem) return sendHtml(res, layout(ctx, 'Einrichten', `<div class="flash error" role="alert">${esc(problem)}</div><p><a href="/einrichten">Zurück</a></p>`, ''), 400);
  const r = db.prepare("INSERT INTO users (name, username, pass, role) VALUES (?, ?, ?, 'admin')").run(name, username, hashPassword(pw));
  // Startaufgaben aus dem bisherigen Putzplan
  const ins = db.prepare('INSERT INTO task_defs (title, unit, every, next_due) VALUES (?, ?, ?, ?)');
  ins.run('Kaffeemaschine reinigen', 'months', 3, '2027-02-15');
  ins.run('Geschirrspüler reinigen', 'months', 3, '2026-12-28');
  redirect(res, '/', { 'Set-Cookie': cookieHeader(createSession(Number(r.lastInsertRowid)), SESSION_DAYS * 86400) });
});

// ---------- Zeiterfassung ----------
const pad2 = (n) => String(n).padStart(2, '0');
function wallAsUtc(ms) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms));
  const o = {};
  for (const p of parts) o[p.type] = p.value;
  return Date.UTC(+o.year, +o.month - 1, +o.day, +o.hour, +o.minute, +o.second);
}
const offsetMs = (ms) => wallAsUtc(Math.floor(ms / 1000) * 1000) - Math.floor(ms / 1000) * 1000;
function localToMs(str) { // 'YYYY-MM-DD HH:MM' in Berliner Zeit
  const [d, t] = str.split(/[ T]/);
  const [y, m, dd] = d.split('-').map(Number);
  const [h, mi] = t.split(':').map(Number);
  const wall = Date.UTC(y, m - 1, dd, h, mi);
  let ms = wall - offsetMs(wall);
  ms = wall - offsetMs(ms);
  return ms;
}
const isStamp = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}[ T]([01]\d|2[0-3]):[0-5]\d$/.test(s) && isDate(s.slice(0, 10));
const toStamp = (s) => s.replace('T', ' ');
const hhmm = (min) => `${min < 0 ? '-' : ''}${Math.floor(Math.abs(min) / 60)}:${pad2(Math.abs(min) % 60)}`;
const hhmmSigned = (min) => (min > 0 ? '+' : '') + hhmm(min);
const dec = (min) => Math.round((min / 60) * 100) / 100;
const decText = (min) => dec(min).toFixed(2).replace('.', ',');
const stampShort = (s) => (s ? `${s.slice(8, 10)}.${s.slice(5, 7)}. ${s.slice(11, 16)}` : '');
function planMinutes(s) {
  const endDate = s.end <= s.start ? addDays(s.date, 1) : s.date;
  return Math.round((localToMs(`${endDate} ${s.end}`) - localToMs(`${s.date} ${s.start}`)) / 60000);
}
function rowCalc(s) {
  const soll = planMinutes(s);
  if (s.act_start && s.act_end) {
    const ist = Math.round((localToMs(s.act_end) - localToMs(s.act_start)) / 60000);
    return { soll, ist, netto: ist - s.pause_min - s.bereit_min, abw: ist - soll, done: true };
  }
  return { soll, ist: null, netto: null, abw: null, done: false };
}
function logTime(shiftId, actorId, action, detail = '') {
  db.prepare('INSERT INTO time_log (shift_id, actor_id, at, action, detail) VALUES (?, ?, ?, ?, ?)').run(shiftId, actorId, nowText(), action, detail);
}
const intIn = (v, max = 1440) => { const n = Number(String(v ?? '').trim() === '' ? 0 : v); return Number.isInteger(n) && n >= 0 && n <= max ? n : null; };
const monthOf = (q) => (/^\d{4}-(0[1-9]|1[0-2])$/.test(q || '') ? q : today().slice(0, 7));
const monthLabel = (m) => new Intl.DateTimeFormat('de-DE', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(parseDate(`${m}-01`));
function monthNav(base, month, extra = '') {
  const first = `${month}-01`;
  return `<nav class="pager noprint" aria-label="Monat wechseln"><a class="btn secondary" href="${base}?monat=${addMonths(first, -1).slice(0, 7)}${extra}">Vormonat</a><strong>${esc(monthLabel(month))}</strong><a class="btn secondary" href="${base}?monat=${addMonths(first, 1).slice(0, 7)}${extra}">Folgemonat</a></nav>`;
}
const shiftLine = (s) => `${fullDate(s.date)}, ${shiftTime(s)}`;

function stampCard(ctx, u) {
  const t = today();
  const running = db.prepare('SELECT * FROM shifts WHERE user_id = ? AND act_start IS NOT NULL AND act_end IS NULL ORDER BY date DESC LIMIT 1').get(u.id);
  if (running) {
    return `<section class="card" aria-labelledby="zk"><h2 id="zk" style="margin-top:0">Dein Dienst läuft</h2>
<p>Begonnen am ${esc(stampShort(running.act_start))} Uhr (geplant: ${esc(shiftLine(running))}).</p>
<form method="post" action="/zeit/${running.id}/gehen">${csrfField(ctx)}
<div class="row"><div><label for="g-pause">Pausen insgesamt (Minuten)</label><input type="number" id="g-pause" name="pause_min" min="0" max="1440" value="0"></div>
<div><label for="g-bereit">Bereitschaft insgesamt (Minuten)</label><input type="number" id="g-bereit" name="bereit_min" min="0" max="1440" value="0"></div></div>
<label for="g-note">Bemerkung zum Dienst (freiwillig)</label><textarea id="g-note" name="time_note" maxlength="500"></textarea>
<button type="submit" class="good">Dienst beenden</button></form></section>`;
  }
  const sh = db.prepare('SELECT * FROM shifts WHERE user_id = ? AND date = ? AND act_start IS NULL ORDER BY start, id LIMIT 1').get(u.id, t);
  if (sh) {
    return `<section class="card" aria-labelledby="zk"><h2 id="zk" style="margin-top:0">Heute: dein Dienst</h2>
<p>${esc(shiftLine(sh))}</p>
<form method="post" action="/zeit/${sh.id}/kommen">${csrfField(ctx)}<button type="submit" class="good">Dienst beginnen</button></form></section>`;
  }
  return `<section class="card" aria-labelledby="zk"><h2 id="zk" style="margin-top:0">Zeiterfassung</h2><p>Heute ist kein Dienst für dich eingetragen oder er ist schon erfasst. Fehlende Zeiten kannst du unter <a href="/zeiten">Meine Zeiten</a> nachtragen.</p></section>`;
}

route('POST', '/zeit/(\\d+)/kommen', { auth: true }, (ctx, req, res, m) => {
  const u = ctx.session.user;
  const s = db.prepare('SELECT * FROM shifts WHERE id = ?').get(Number(m[1]));
  if (!s || s.user_id !== u.id || s.date !== today() || s.act_start) { setFlash(ctx, 'error', 'Diesen Dienst kannst du jetzt nicht beginnen.'); return redirect(res, '/'); }
  if (db.prepare('SELECT 1 FROM shifts WHERE user_id = ? AND act_start IS NOT NULL AND act_end IS NULL').get(u.id)) { setFlash(ctx, 'error', 'Es läuft schon ein Dienst. Bitte beende ihn zuerst.'); return redirect(res, '/'); }
  const now = nowText();
  db.prepare('UPDATE shifts SET act_start = ? WHERE id = ?').run(now, s.id);
  logTime(s.id, u.id, 'Dienst begonnen', now);
  setFlash(ctx, 'ok', `Dienst begonnen um ${now.slice(11)} Uhr.`);
  redirect(res, '/');
});
route('POST', '/zeit/(\\d+)/gehen', { auth: true }, (ctx, req, res, m) => {
  const u = ctx.session.user;
  const s = db.prepare('SELECT * FROM shifts WHERE id = ?').get(Number(m[1]));
  if (!s || s.user_id !== u.id || !s.act_start || s.act_end) { setFlash(ctx, 'error', 'Dieser Dienst läuft nicht.'); return redirect(res, '/'); }
  const pause = intIn(ctx.form.get('pause_min'));
  const bereit = intIn(ctx.form.get('bereit_min'));
  const now = nowText();
  const ist = Math.round((localToMs(now) - localToMs(s.act_start)) / 60000);
  if (pause === null || bereit === null || pause + bereit > ist) { setFlash(ctx, 'error', 'Bitte Pause und Bereitschaft prüfen. Zusammen dürfen sie nicht länger sein als der Dienst.'); return redirect(res, '/'); }
  db.prepare('UPDATE shifts SET act_end = ?, pause_min = ?, bereit_min = ?, time_note = ? WHERE id = ?').run(now, pause, bereit, clean(ctx.form.get('time_note')), s.id);
  logTime(s.id, u.id, 'Dienst beendet', `${now}, Pause ${pause} Min, Bereitschaft ${bereit} Min`);
  setFlash(ctx, 'ok', `Dienst beendet um ${now.slice(11)} Uhr. Gesamtdauer ${hhmm(ist)} Stunden.`);
  redirect(res, '/');
});

route('POST', '/zeit/(\\d+)/speichern', { auth: true }, (ctx, req, res, m) => {
  const u = ctx.session.user;
  const s = db.prepare('SELECT * FROM shifts WHERE id = ?').get(Number(m[1]));
  const back = `/zeiten?monat=${s ? s.date.slice(0, 7) : today().slice(0, 7)}`;
  if (!s || (u.role !== 'admin' && (s.user_id !== u.id || s.confirmed))) { setFlash(ctx, 'error', 'Das kannst du nicht ändern. Bestätigte Zeiten ändert nur Leon.'); return redirect(res, back); }
  const a = clean(ctx.form.get('act_start'), 16); const e = clean(ctx.form.get('act_end'), 16);
  const pause = intIn(ctx.form.get('pause_min')); const bereit = intIn(ctx.form.get('bereit_min'));
  const note = clean(ctx.form.get('time_note'));
  if (pause === null || bereit === null) { setFlash(ctx, 'error', 'Pause und Bereitschaft bitte in Minuten angeben.'); return redirect(res, back); }
  let na = null; let ne = null;
  if (a || e) {
    if (!isStamp(a) || !isStamp(e)) { setFlash(ctx, 'error', 'Bitte Beginn und Ende mit Datum und Uhrzeit ausfüllen, oder beides leer lassen.'); return redirect(res, back); }
    na = toStamp(a); ne = toStamp(e);
    const ist = Math.round((localToMs(ne) - localToMs(na)) / 60000);
    if (ist <= 0 || ist > 72 * 60 || pause + bereit > ist) { setFlash(ctx, 'error', 'Die Zeiten passen nicht zusammen. Das Ende muss nach dem Beginn liegen, Pause und Bereitschaft dürfen nicht länger sein als der Dienst.'); return redirect(res, back); }
  }
  const before = `${s.act_start || '–'} bis ${s.act_end || '–'}, Pause ${s.pause_min}, Bereitschaft ${s.bereit_min}`;
  db.prepare('UPDATE shifts SET act_start = ?, act_end = ?, pause_min = ?, bereit_min = ?, time_note = ?, confirmed = ? WHERE id = ?')
    .run(na, ne, pause, bereit, note, u.role === 'admin' ? s.confirmed : 0, s.id);
  logTime(s.id, u.id, u.role === 'admin' ? 'Von Leon geändert' : 'Von der Assistenz nachgetragen', `vorher: ${before}; jetzt: ${na || '–'} bis ${ne || '–'}, Pause ${pause}, Bereitschaft ${bereit}`);
  setFlash(ctx, 'ok', 'Zeiten gespeichert.');
  redirect(res, back);
});
route('POST', '/zeit/(\\d+)/bestaetigen', { auth: true, admin: true }, (ctx, req, res, m) => {
  const s = db.prepare('SELECT * FROM shifts WHERE id = ?').get(Number(m[1]));
  if (s && s.act_end) { db.prepare('UPDATE shifts SET confirmed = 1 WHERE id = ?').run(s.id); logTime(s.id, ctx.session.user.id, 'Bestätigt'); setFlash(ctx, 'ok', 'Bestätigt.'); }
  redirect(res, `/zeiten?monat=${s ? s.date.slice(0, 7) : today().slice(0, 7)}`);
});
route('POST', '/zeit/(\\d+)/freigeben', { auth: true, admin: true }, (ctx, req, res, m) => {
  const s = db.prepare('SELECT * FROM shifts WHERE id = ?').get(Number(m[1]));
  if (s) { db.prepare('UPDATE shifts SET confirmed = 0 WHERE id = ?').run(s.id); logTime(s.id, ctx.session.user.id, 'Bestätigung aufgehoben'); setFlash(ctx, 'ok', 'Bestätigung aufgehoben.'); }
  redirect(res, `/zeiten?monat=${s ? s.date.slice(0, 7) : today().slice(0, 7)}`);
});
route('POST', '/zeiten/bestaetigen', { auth: true, admin: true }, (ctx, req, res) => {
  const month = monthOf(clean(ctx.form.get('monat'), 7));
  const uid = Number(ctx.form.get('user_id'));
  const first = `${month}-01`;
  const list = db.prepare('SELECT id FROM shifts WHERE user_id = ? AND date >= ? AND date < ? AND act_end IS NOT NULL AND confirmed = 0').all(uid, first, addMonths(first, 1));
  for (const r of list) { db.prepare('UPDATE shifts SET confirmed = 1 WHERE id = ?').run(r.id); logTime(r.id, ctx.session.user.id, 'Bestätigt', 'gesammelt für den Monat'); }
  setFlash(ctx, 'ok', `${list.length} ${list.length === 1 ? 'Dienst' : 'Dienste'} bestätigt.`);
  redirect(res, `/zeiten?monat=${month}`);
});

function shiftDetails(ctx, s, isAdmin) {
  const c = rowCalc(s);
  const locked = !isAdmin && s.confirmed;
  const summary = `${esc(fullDate(s.date))} · Soll ${hhmm(c.soll)} · ${c.done ? `Ist ${esc(stampShort(s.act_start))} bis ${esc(stampShort(s.act_end))} (${hhmm(c.ist)})` : s.act_start ? 'läuft' : 'nicht erfasst'}${s.confirmed ? ' · bestätigt' : ''}`;
  const logs = db.prepare(`SELECT l.*, u.name FROM time_log l LEFT JOIN users u ON u.id = l.actor_id WHERE l.shift_id = ? ORDER BY l.id`).all(s.id);
  let inner = `<p class="meta">Geplant: ${esc(shiftLine(s))}</p>`;
  if (c.done) inner += `<p>Ist gesamt ${hhmm(c.ist)}, Pause ${s.pause_min} Min, Bereitschaft ${s.bereit_min} Min, Arbeitszeit netto ${hhmm(c.netto)}, Abweichung zum Soll ${hhmmSigned(c.abw)}.</p>`;
  if (s.time_note) inner += `<p class="hint"><strong>Bemerkung:</strong> ${esc(s.time_note)}</p>`;
  if (locked) inner += '<p>Diese Zeiten sind von Leon bestätigt und können nur noch von ihm geändert werden.</p>';
  else {
    inner += `<form method="post" action="/zeit/${s.id}/speichern">${csrfField(ctx)}
<div class="row"><div><label for="as${s.id}">Beginn (Datum und Uhrzeit)</label><input type="datetime-local" id="as${s.id}" name="act_start" value="${esc((s.act_start || '').replace(' ', 'T'))}"></div>
<div><label for="ae${s.id}">Ende (Datum und Uhrzeit)</label><input type="datetime-local" id="ae${s.id}" name="act_end" value="${esc((s.act_end || '').replace(' ', 'T'))}"></div></div>
<div class="row"><div><label for="pm${s.id}">Pausen (Minuten)</label><input type="number" id="pm${s.id}" name="pause_min" min="0" max="1440" value="${s.pause_min}"></div>
<div><label for="bm${s.id}">Bereitschaft (Minuten)</label><input type="number" id="bm${s.id}" name="bereit_min" min="0" max="1440" value="${s.bereit_min}"></div></div>
<label for="tn${s.id}">Bemerkung (freiwillig)</label><input type="text" id="tn${s.id}" name="time_note" value="${esc(s.time_note)}" maxlength="500">
<button type="submit">Zeiten speichern</button>
${isAdmin && c.done && !s.confirmed ? `<button type="submit" class="good" formaction="/zeit/${s.id}/bestaetigen">Bestätigen</button>` : ''}
${isAdmin && s.confirmed ? `<button type="submit" class="secondary" formaction="/zeit/${s.id}/freigeben">Bestätigung aufheben</button>` : ''}</form>`;
  }
  if (logs.length) inner += `<h3 style="margin-top:1rem">Änderungsprotokoll</h3><ul>${logs.map((l) => `<li>${esc(l.at)}: ${esc(l.action)} (${esc(l.name || 'unbekannt')})${l.detail ? ` – ${esc(l.detail)}` : ''}</li>`).join('')}</ul>`;
  return `<details class="card"><summary>${summary}</summary>${inner}</details>`;
}

route('GET', '/zeiten', { auth: true }, (ctx, req, res) => {
  const u = ctx.session.user;
  const isAdmin = u.role === 'admin';
  const sp = new URL(req.url, 'http://x').searchParams;
  const month = monthOf(sp.get('monat'));
  const first = `${month}-01`;
  const filter = isAdmin && /^\d+$/.test(sp.get('user') || '') ? Number(sp.get('user')) : null;
  const rows = db.prepare(`SELECT s.*, u.name FROM shifts s JOIN users u ON u.id = s.user_id
    WHERE s.date >= ? AND s.date < ? ${isAdmin ? (filter ? 'AND s.user_id = ?' : '') : 'AND s.user_id = ?'} ORDER BY u.name, s.date, s.start`)
    .all(...[first, addMonths(first, 1)].concat(isAdmin ? (filter ? [filter] : []) : [u.id]));
  let body = monthNav('/zeiten', month, filter ? `&user=${filter}` : '');
  if (isAdmin) {
    const people = db.prepare("SELECT id, name FROM users WHERE role = 'assistant' ORDER BY name").all();
    body += `<form method="get" action="/zeiten" class="noprint"><input type="hidden" name="monat" value="${month}">
<label for="f-user">Person</label><select id="f-user" name="user"><option value="">Alle</option>${people.map((p) => `<option value="${p.id}"${filter === p.id ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select>
<button type="submit" class="secondary">Anzeigen</button></form>`;
  }
  body += '<p class="meta">Soll ist der geplante Dienst. Ist ist die erfasste Zeit. Abweichung = Ist gesamt minus Soll. Arbeitszeit netto = Ist gesamt minus Pausen minus Bereitschaft.</p>';
  if (!rows.length) body += '<p>In diesem Monat sind keine Dienste eingetragen.</p>';
  const groups = new Map();
  for (const r of rows) { if (!groups.has(r.user_id)) groups.set(r.user_id, { name: r.name, list: [] }); groups.get(r.user_id).list.push(r); }
  for (const [uid, g] of groups) {
    const calc = g.list.map(rowCalc);
    const sum = (k) => calc.reduce((a, c) => a + (c[k] || 0), 0);
    const open = g.list.filter((s, i) => calc[i].done && !s.confirmed).length;
    body += `<h2>${esc(g.name)}</h2><p>${g.list.length} Dienste geplant, ${calc.filter((c) => c.done).length} erfasst. Ist gesamt ${hhmm(sum('ist'))} (${decText(sum('ist'))} Std), Pausen ${hhmm(g.list.reduce((a, s) => a + s.pause_min, 0))}, Bereitschaft ${hhmm(g.list.reduce((a, s) => a + s.bereit_min, 0))}, Arbeitszeit netto ${hhmm(sum('netto'))}.</p>
<p class="noprint"><a class="btn secondary" href="/nachweis?monat=${month}&amp;user=${uid}">Monatsnachweis ansehen und drucken</a>
<a class="btn secondary" href="/nachweis.xlsx?monat=${month}&amp;user=${uid}">Als Excel herunterladen</a></p>`;
    if (isAdmin && open) body += `<form method="post" action="/zeiten/bestaetigen" class="noprint">${csrfField(ctx)}<input type="hidden" name="monat" value="${month}"><input type="hidden" name="user_id" value="${uid}"><button type="submit" class="good">Alle ${open} erfassten Dienste bestätigen</button></form>`;
    body += g.list.map((s) => shiftDetails(ctx, s, isAdmin)).join('');
  }
  sendHtml(res, layout(ctx, isAdmin ? 'Zeiten' : 'Meine Zeiten', body, '/zeiten'));
});

// ----- Nachweis -----
function nachweisData(month, uid) {
  const first = `${month}-01`;
  const user = db.prepare("SELECT id, name FROM users WHERE id = ? AND role = 'assistant'").get(uid);
  if (!user) return null;
  const shifts = db.prepare('SELECT * FROM shifts WHERE user_id = ? AND date >= ? AND date < ? ORDER BY date, start').all(uid, first, addMonths(first, 1));
  const rows = shifts.map((s) => ({ s, c: rowCalc(s) }));
  const t = { soll: 0, ist: 0, pause: 0, bereit: 0, netto: 0, abw: 0, open: 0 };
  for (const { s, c } of rows) {
    t.soll += c.soll;
    if (c.done) { t.ist += c.ist; t.pause += s.pause_min; t.bereit += s.bereit_min; t.netto += c.netto; t.abw += c.abw; } else t.open += 1;
  }
  return { user, rows, t };
}
function nachweisUser(ctx, sp) {
  const u = ctx.session.user;
  if (u.role !== 'admin') return u.id;
  return /^\d+$/.test(sp.get('user') || '') ? Number(sp.get('user')) : null;
}
route('GET', '/nachweis', { auth: true }, (ctx, req, res) => {
  const sp = new URL(req.url, 'http://x').searchParams;
  const month = monthOf(sp.get('monat'));
  const uid = nachweisUser(ctx, sp);
  if (!uid) {
    const people = db.prepare("SELECT id, name FROM users WHERE role = 'assistant' ORDER BY name").all();
    return sendHtml(res, layout(ctx, 'Monatsnachweis', `<p>Für wen soll der Nachweis sein?</p><ul>${people.map((p) => `<li><a href="/nachweis?monat=${month}&amp;user=${p.id}">${esc(p.name)}</a></li>`).join('')}</ul>`, '/zeiten'));
  }
  const d = nachweisData(month, uid);
  if (!d) return sendHtml(res, layout(ctx, 'Nachweis', '<p>Diese Person gibt es nicht.</p>', '/zeiten'), 404);
  let body = monthNav('/nachweis', month, `&user=${uid}`);
  body += `<p class="noprint"><a class="btn secondary" href="/nachweis.xlsx?monat=${month}&amp;user=${uid}">Als Excel herunterladen</a> <a class="btn secondary" href="/zeiten?monat=${month}${ctx.session.user.role === 'admin' ? `&amp;user=${uid}` : ''}">Zurück zu den Zeiten</a></p>
<p class="noprint meta">Zum Speichern als PDF: im Browser „Drucken“ wählen (Strg+P oder Cmd+P) und als Ziel „Als PDF speichern“.</p>
<p><strong>Monatsnachweis ${esc(monthLabel(month))}</strong><br>Assistenz: ${esc(d.user.name)}<br>Erstellt am ${esc(deDate(today()))}</p>`;
  body += '<table><thead><tr><th scope="col">Datum</th><th scope="col">Soll</th><th scope="col">Ist von</th><th scope="col">Ist bis</th><th scope="col">Pause</th><th scope="col">Bereitschaft</th><th scope="col">Ist gesamt</th><th scope="col">Netto</th><th scope="col">Abweichung</th><th scope="col">Status</th></tr></thead><tbody>';
  for (const { s, c } of d.rows) {
    body += `<tr><td>${esc(fullDate(s.date))}</td><td>${esc(s.start)}–${esc(s.end)} (${hhmm(c.soll)})</td><td>${esc(stampShort(s.act_start)) || '–'}</td><td>${esc(stampShort(s.act_end)) || '–'}</td>
<td>${c.done ? `${s.pause_min} Min` : '–'}</td><td>${c.done ? `${s.bereit_min} Min` : '–'}</td><td>${c.done ? hhmm(c.ist) : '–'}</td><td>${c.done ? hhmm(c.netto) : '–'}</td><td>${c.done ? hhmmSigned(c.abw) : '–'}</td>
<td>${c.done ? (s.confirmed ? 'bestätigt' : 'erfasst') : 'nicht erfasst'}${s.time_note ? `<br><span class="meta">${esc(s.time_note)}</span>` : ''}</td></tr>`;
  }
  body += `</tbody><tfoot><tr><th scope="row">Summe</th><td>${hhmm(d.t.soll)}</td><td></td><td></td><td>${hhmm(d.t.pause)}</td><td>${hhmm(d.t.bereit)}</td><td>${hhmm(d.t.ist)}</td><td>${hhmm(d.t.netto)}</td><td>${hhmmSigned(d.t.abw)}</td><td></td></tr></tfoot></table>
<p>Ist gesamt ${decText(d.t.ist)} Std, Arbeitszeit netto ${decText(d.t.netto)} Std, Bereitschaft ${decText(d.t.bereit)} Std, Pausen ${decText(d.t.pause)} Std.${d.t.open ? ` Noch nicht erfasst: ${d.t.open} ${d.t.open === 1 ? 'Dienst' : 'Dienste'}.` : ''}</p>
<p class="meta">Soll = geplanter Dienst. Abweichung = Ist gesamt minus Soll, nur für erfasste Dienste. Netto = Ist gesamt minus Pausen minus Bereitschaft.</p>
<div style="display:flex;gap:3rem;margin-top:4rem;flex-wrap:wrap"><div style="flex:1 1 14rem;border-top:2px solid currentColor;padding-top:.3rem">Datum, Unterschrift Assistenz</div><div style="flex:1 1 14rem;border-top:2px solid currentColor;padding-top:.3rem">Datum, Unterschrift Auftraggeber</div></div>`;
  sendHtml(res, layout(ctx, 'Monatsnachweis', body, '/zeiten'));
});

// ----- Excel ohne Zusatzpakete -----
const xmlEsc = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const colLetter = (i) => { let s = ''; let n = i + 1; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };
function zipStore(files) {
  const locals = []; const centrals = []; let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name); const crc = zlib.crc32(f.data); const size = f.data.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(0, 8); lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x21, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(size, 18); lh.writeUInt32LE(size, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, name, f.data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(0, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(size, 20); ch.writeUInt32LE(size, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + size;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
// Zellen: Text, Zahl, { b: 'fetter Text' } oder { n: Zahl } (zwei Nachkommastellen)
function buildXlsx(sheetName, rows, widths) {
  const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const cell = (v, r, c) => {
    const ref = `${colLetter(c)}${r + 1}`;
    if (v === null || v === undefined || v === '') return '';
    if (typeof v === 'number') return `<c r="${ref}"><v>${v}</v></c>`;
    if (typeof v === 'object' && 'n' in v) return `<c r="${ref}" s="2"><v>${v.n}</v></c>`;
    if (typeof v === 'object' && 'b' in v) return `<c r="${ref}" s="1" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v.b)}</t></is></c>`;
    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
  };
  const sheetRows = rows.map((row, r) => `<row r="${r + 1}">${row.map((v, c) => cell(v, r, c)).join('')}</row>`).join('');
  const cols = `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`;
  const files = [
    ['[Content_Types].xml', `${X}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
    ['_rels/.rels', `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${X}<workbook xmlns="${NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xmlEsc(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', `${X}<styleSheet xmlns="${NS}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`],
    ['xl/worksheets/sheet1.xml', `${X}<worksheet xmlns="${NS}">${cols}<sheetData>${sheetRows}</sheetData></worksheet>`],
  ];
  return zipStore(files.map(([name, text]) => ({ name, data: Buffer.from(text, 'utf8') })));
}
route('GET', '/nachweis\\.xlsx', { auth: true }, (ctx, req, res) => {
  const sp = new URL(req.url, 'http://x').searchParams;
  const month = monthOf(sp.get('monat'));
  const uid = nachweisUser(ctx, sp);
  const d = uid ? nachweisData(month, uid) : null;
  if (!d) return sendHtml(res, layout(ctx, 'Nachweis', '<p>Diese Person gibt es nicht.</p>', '/zeiten'), 404);
  const rows = [
    [{ b: `Monatsnachweis ${monthLabel(month)}` }],
    ['Assistenz', d.user.name],
    ['Erstellt am', deDate(today())],
    [],
    ['Datum', 'Wochentag', 'Soll von', 'Soll bis', 'Soll (Std)', 'Ist von', 'Ist bis', 'Pause (Min)', 'Bereitschaft (Min)', 'Ist gesamt (Std)', 'Arbeitszeit netto (Std)', 'Abweichung zum Soll (Std)', 'Status', 'Bemerkung'].map((b) => ({ b })),
  ];
  for (const { s, c } of d.rows) {
    rows.push([deDate(s.date), weekdayLong(s.date), s.start, s.end, { n: dec(c.soll) }, s.act_start ? stampShort(s.act_start) : '', s.act_end ? stampShort(s.act_end) : '',
      c.done ? s.pause_min : '', c.done ? s.bereit_min : '', c.done ? { n: dec(c.ist) } : '', c.done ? { n: dec(c.netto) } : '', c.done ? { n: dec(c.abw) } : '',
      c.done ? (s.confirmed ? 'bestätigt' : 'erfasst') : 'nicht erfasst', s.time_note]);
  }
  rows.push([{ b: 'Summe' }, '', '', '', { n: dec(d.t.soll) }, '', '', d.t.pause, d.t.bereit, { n: dec(d.t.ist) }, { n: dec(d.t.netto) }, { n: dec(d.t.abw) }, '', d.t.open ? `${d.t.open} Dienst(e) nicht erfasst` : '']);
  const buf = buildXlsx('Nachweis', rows, [12, 14, 9, 9, 10, 14, 14, 12, 17, 15, 20, 22, 14, 40]);
  const fname = `Nachweis_${d.user.name.replace(/[^\p{L}\p{N}]+/gu, '_')}_${month}.xlsx`;
  res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(buf);
});

// ---------- Wünsche und Tausch ----------
const REQ_STATUS = { offen: 'offen', kollege: 'wartet auf die Zustimmung des Kollegen', leon: 'wartet auf Leon', ok: 'angenommen', nein: 'abgelehnt', zurueck: 'zurückgezogen' };
const nameOf = (id) => { const r = id ? db.prepare('SELECT name FROM users WHERE id = ?').get(id) : null; return r ? r.name : 'niemand festgelegt'; };
const shiftById = (id) => (id ? db.prepare('SELECT * FROM shifts WHERE id = ?').get(id) : null);
function describeRequest(r) {
  if (r.kind === 'wunsch') return `${r.wish === 'frei' ? 'Wunsch: frei am' : 'Wunsch: Dienst am'} ${fullDate(r.date)}`;
  const s = shiftById(r.shift_id); const c = shiftById(r.counter_shift_id);
  return `Tausch: ${nameOf(r.user_id)} gibt den Dienst ${s ? shiftLine(s) : '(gelöscht)'} ab${r.colleague_id ? `, gewünschte Übernahme durch ${nameOf(r.colleague_id)}` : ''}${c ? `, dafür den Dienst ${shiftLine(c)}` : ''}`;
}
function executeSwap(r, takerId) {
  const s = shiftById(r.shift_id);
  if (!s || s.user_id !== r.user_id || s.act_start) return 'Der Dienst gehört nicht mehr der anfragenden Person oder ist schon begonnen.';
  const c = shiftById(r.counter_shift_id);
  if (r.counter_shift_id && (!c || c.user_id !== takerId || c.act_start)) return 'Der Gegendienst gehört nicht mehr dem Kollegen oder ist schon begonnen.';
  if (!db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'assistant' AND active = 1").get(takerId)) return 'Die übernehmende Person ist nicht (mehr) freigegeben.';
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE shifts SET user_id = ? WHERE id = ?').run(takerId, s.id);
    if (c) db.prepare('UPDATE shifts SET user_id = ? WHERE id = ?').run(r.user_id, c.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return '';
}
const openReqShifts = () => db.prepare("SELECT shift_id, counter_shift_id FROM requests WHERE kind = 'tausch' AND status IN ('kollege','leon')").all().flatMap((r) => [r.shift_id, r.counter_shift_id]).filter(Boolean);

function requestCard(ctx, r, mode) {
  const note = r.note ? `<p class="hint"><strong>Notiz:</strong> ${esc(r.note)}</p>` : '';
  const reply = r.reply ? `<p class="hint"><strong>Antwort:</strong> ${esc(r.reply)}</p>` : '';
  let actions = '';
  if (mode === 'kollege') {
    actions = `<form method="post" action="/anfragen/${r.id}/kollege">${csrfField(ctx)}<button type="submit" name="answer" value="ja" class="good">Zustimmen</button><button type="submit" name="answer" value="nein" class="danger">Ablehnen</button></form>`;
  } else if (mode === 'admin' && (r.status === 'offen' || r.status === 'leon' || r.status === 'kollege')) {
    const taker = r.kind === 'tausch' && r.status === 'leon'
      ? `<label for="t${r.id}">Übernimmt den Dienst</label><select id="t${r.id}" name="taker">${userOptions(r.colleague_id || '', '<option value="">Bitte wählen</option>').replace(new RegExp(`<option value="${r.user_id}"[^>]*>[^<]*</option>`), '')}</select>` : '';
    actions = `<form method="post" action="/anfragen/${r.id}/entscheiden">${csrfField(ctx)}${taker}
<label for="r${r.id}">Antwort an die Assistenz (freiwillig)</label><input type="text" id="r${r.id}" name="reply" maxlength="300">
${r.status === 'kollege' ? '' : '<button type="submit" name="answer" value="ja" class="good">Annehmen</button>'}<button type="submit" name="answer" value="nein" class="danger">Ablehnen</button></form>`;
  } else if (mode === 'own' && ['offen', 'kollege', 'leon'].includes(r.status)) {
    actions = `<form method="post" action="/anfragen/${r.id}/zurueck">${csrfField(ctx)}<button type="submit" class="secondary">Zurückziehen</button></form>`;
  }
  return `<article class="card"><h3>${esc(describeRequest(r))}</h3><p class="meta">Von ${esc(nameOf(r.user_id))}, gestellt am ${esc(r.created_at)} · Stand: <span class="tag">${esc(REQ_STATUS[r.status])}</span></p>${note}${reply}${actions}</article>`;
}

route('GET', '/anfragen', { auth: true }, (ctx, req, res) => {
  const u = ctx.session.user;
  const t = today();
  let body = '';
  if (u.role === 'admin') {
    const open = db.prepare("SELECT * FROM requests WHERE status IN ('offen','leon','kollege') ORDER BY id").all();
    const done = db.prepare("SELECT * FROM requests WHERE status IN ('ok','nein','zurueck') ORDER BY id DESC LIMIT 15").all();
    body += '<h2>Offen</h2>' + (open.length ? open.map((r) => requestCard(ctx, r, 'admin')).join('') : '<p>Keine offenen Anfragen.</p>');
    body += '<h2>Zuletzt erledigt</h2>' + (done.length ? done.map((r) => requestCard(ctx, r, 'none')).join('') : '<p>Noch nichts erledigt.</p>');
    return sendHtml(res, layout(ctx, 'Anfragen', body, '/anfragen'));
  }
  const incoming = db.prepare("SELECT * FROM requests WHERE kind = 'tausch' AND status = 'kollege' AND colleague_id = ? ORDER BY id").all(u.id);
  if (incoming.length) body += '<h2>Anfragen an dich</h2><p>Ein Kollege möchte einen Dienst mit dir tauschen.</p>' + incoming.map((r) => requestCard(ctx, r, 'kollege')).join('');
  const blocked = new Set(openReqShifts());
  const mine = db.prepare('SELECT * FROM shifts WHERE user_id = ? AND date >= ? AND act_start IS NULL ORDER BY date, start').all(u.id, t).filter((s) => !blocked.has(s.id));
  const others = db.prepare(`SELECT s.*, x.name FROM shifts s JOIN users x ON x.id = s.user_id WHERE s.user_id != ? AND x.active = 1 AND x.role = 'assistant' AND s.date >= ? AND s.act_start IS NULL ORDER BY s.date, s.start`).all(u.id, t).filter((s) => !blocked.has(s.id));
  const colleagues = db.prepare("SELECT id, name FROM users WHERE role = 'assistant' AND active = 1 AND id != ? ORDER BY name").all(u.id);
  body += `<h2>Wunsch äußern</h2><form method="post" action="/anfragen/wunsch" class="card">${csrfField(ctx)}
<div class="row"><div><label for="w-datum">Für den Tag</label><input type="date" id="w-datum" name="date" min="${t}" value="${addDays(t, 1)}" required></div>
<div><label for="w-art">Ich möchte</label><select id="w-art" name="wish"><option value="frei">an dem Tag frei haben</option><option value="dienst">an dem Tag Dienst haben</option></select></div></div>
<label for="w-note">Notiz (freiwillig)</label><input type="text" id="w-note" name="note" maxlength="300">
<button type="submit">Wunsch senden</button></form>`;
  body += '<h2>Dienst tauschen oder abgeben</h2>';
  if (!mine.length) body += '<p>Du hast keine kommenden Dienste, die du tauschen könntest.</p>';
  else {
    body += `<form method="post" action="/anfragen/tausch" class="card">${csrfField(ctx)}
<label for="x-dienst">Mein Dienst</label><select id="x-dienst" name="shift_id" required>${mine.map((s) => `<option value="${s.id}">${esc(shiftLine(s))}</option>`).join('')}</select>
<label for="x-gegen">Dienst des Kollegen im Tausch (freiwillig)</label><select id="x-gegen" name="counter_shift_id"><option value="">Kein Gegendienst</option>${others.map((s) => `<option value="${s.id}">${esc(s.name)}: ${esc(shiftLine(s))}</option>`).join('')}</select>
<label for="x-koll">Oder einen Kollegen fragen, der meinen Dienst übernimmt (freiwillig)</label><select id="x-koll" name="colleague_id"><option value="">Niemand bestimmtes</option>${colleagues.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>
<label for="x-note">Notiz (freiwillig)</label><input type="text" id="x-note" name="note" maxlength="300">
<p class="meta">Wählst du einen Gegendienst, wird dessen Besitzer gefragt. Danach entscheidet Leon. Erst dann ändert sich der Dienstplan.</p>
<button type="submit">Anfrage senden</button></form>`;
  }
  const own = db.prepare('SELECT * FROM requests WHERE user_id = ? ORDER BY id DESC LIMIT 20').all(u.id);
  body += '<h2>Meine Anfragen</h2>' + (own.length ? own.map((r) => requestCard(ctx, r, 'own')).join('') : '<p>Du hast noch nichts angefragt.</p>');
  sendHtml(res, layout(ctx, 'Wünsche und Tausch', body, '/anfragen'));
});

route('POST', '/anfragen/wunsch', { auth: true }, (ctx, req, res) => {
  const u = ctx.session.user;
  const date = clean(ctx.form.get('date'), 10); const wish = clean(ctx.form.get('wish'), 10);
  if (u.role !== 'assistant' || !isDate(date) || date < today() || !['frei', 'dienst'].includes(wish)) { setFlash(ctx, 'error', 'Bitte ein Datum ab heute und die Art des Wunsches angeben.'); return redirect(res, '/anfragen'); }
  db.prepare("INSERT INTO requests (kind, user_id, date, wish, note, status, created_at) VALUES ('wunsch', ?, ?, ?, ?, 'offen', ?)").run(u.id, date, wish, clean(ctx.form.get('note'), 300), nowText());
  setFlash(ctx, 'ok', 'Dein Wunsch ist bei Leon angekommen.');
  redirect(res, '/anfragen');
});
route('POST', '/anfragen/tausch', { auth: true }, (ctx, req, res) => {
  const u = ctx.session.user;
  const t = today();
  const blocked = new Set(openReqShifts());
  const s = shiftById(Number(ctx.form.get('shift_id')));
  const cId = Number(ctx.form.get('counter_shift_id')) || null;
  const c = shiftById(cId);
  let colleague = Number(ctx.form.get('colleague_id')) || null;
  const bad = (m) => { setFlash(ctx, 'error', m); return redirect(res, '/anfragen'); };
  if (u.role !== 'assistant' || !s || s.user_id !== u.id || s.date < t || s.act_start || blocked.has(s.id)) return bad('Diesen Dienst kannst du nicht tauschen.');
  if (cId) {
    if (!c || c.user_id === u.id || c.date < t || c.act_start || blocked.has(c.id)) return bad('Der gewünschte Gegendienst ist nicht verfügbar.');
    colleague = c.user_id;
  }
  if (colleague && (colleague === u.id || !db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'assistant' AND active = 1").get(colleague))) return bad('Der Kollege ist nicht verfügbar.');
  db.prepare("INSERT INTO requests (kind, user_id, shift_id, counter_shift_id, colleague_id, note, status, created_at) VALUES ('tausch', ?, ?, ?, ?, ?, ?, ?)")
    .run(u.id, s.id, cId, colleague, clean(ctx.form.get('note'), 300), colleague ? 'kollege' : 'leon', nowText());
  setFlash(ctx, 'ok', colleague ? 'Deine Anfrage geht jetzt an den Kollegen.' : 'Deine Anfrage ist bei Leon angekommen.');
  redirect(res, '/anfragen');
});
route('POST', '/anfragen/(\\d+)/kollege', { auth: true }, (ctx, req, res, m) => {
  const u = ctx.session.user;
  const r = db.prepare('SELECT * FROM requests WHERE id = ?').get(Number(m[1]));
  if (r && r.kind === 'tausch' && r.status === 'kollege' && r.colleague_id === u.id) {
    const yes = ctx.form.get('answer') === 'ja';
    db.prepare('UPDATE requests SET status = ?, reply = ? WHERE id = ?').run(yes ? 'leon' : 'nein', yes ? '' : `${u.name} hat abgelehnt.`, r.id);
    setFlash(ctx, 'ok', yes ? 'Danke. Jetzt entscheidet Leon.' : 'Abgelehnt.');
  }
  redirect(res, '/anfragen');
});
route('POST', '/anfragen/(\\d+)/zurueck', { auth: true }, (ctx, req, res, m) => {
  const r = db.prepare('SELECT * FROM requests WHERE id = ?').get(Number(m[1]));
  if (r && r.user_id === ctx.session.user.id && ['offen', 'kollege', 'leon'].includes(r.status)) {
    db.prepare("UPDATE requests SET status = 'zurueck', decided_at = ? WHERE id = ?").run(nowText(), r.id);
    setFlash(ctx, 'ok', 'Zurückgezogen.');
  }
  redirect(res, '/anfragen');
});
route('POST', '/anfragen/(\\d+)/entscheiden', { auth: true, admin: true }, (ctx, req, res, m) => {
  const r = db.prepare('SELECT * FROM requests WHERE id = ?').get(Number(m[1]));
  const yes = ctx.form.get('answer') === 'ja';
  const reply = clean(ctx.form.get('reply'), 300);
  if (!r || !['offen', 'leon', 'kollege'].includes(r.status)) return redirect(res, '/anfragen');
  if (yes && r.status === 'kollege') { setFlash(ctx, 'error', 'Der Kollege hat noch nicht geantwortet.'); return redirect(res, '/anfragen'); }
  if (yes && r.kind === 'tausch') {
    const taker = Number(ctx.form.get('taker')) || r.colleague_id;
    if (!taker) { setFlash(ctx, 'error', 'Bitte auswählen, wer den Dienst übernimmt.'); return redirect(res, '/anfragen'); }
    if (r.counter_shift_id && taker !== r.colleague_id) { setFlash(ctx, 'error', 'Bei einem Tausch mit Gegendienst muss der Kollege den Dienst übernehmen.'); return redirect(res, '/anfragen'); }
    const err = executeSwap(r, taker);
    if (err) { setFlash(ctx, 'error', err); return redirect(res, '/anfragen'); }
    db.prepare('UPDATE requests SET colleague_id = ? WHERE id = ?').run(taker, r.id);
  }
  db.prepare('UPDATE requests SET status = ?, reply = ?, decided_at = ? WHERE id = ?').run(yes ? 'ok' : 'nein', reply, nowText(), r.id);
  setFlash(ctx, 'ok', yes ? (r.kind === 'tausch' ? 'Angenommen. Der Dienstplan ist angepasst.' : 'Angenommen.') : 'Abgelehnt.');
  redirect(res, '/anfragen');
});

// ---------- Texterkennung (lokal, Tesseract) ----------
const { execFile } = require('node:child_process');
const os = require('node:os');

const OCR_MAX = 12 * 1024 * 1024;

function parseMultipart(buf, boundary) {
  const fields = new URLSearchParams();
  let file = null;
  const delim = Buffer.from(`--${boundary}`);
  let pos = buf.indexOf(delim);
  while (pos !== -1) {
    const next = buf.indexOf(delim, pos + delim.length);
    if (next === -1) break;
    let part = buf.subarray(pos + delim.length, next);
    if (part.subarray(0, 2).toString() === '--') break;
    if (part.subarray(0, 2).toString() === '\r\n') part = part.subarray(2);
    const sep = part.indexOf('\r\n\r\n');
    if (sep !== -1) {
      const head = part.subarray(0, sep).toString('utf8');
      let body = part.subarray(sep + 4);
      if (body.subarray(body.length - 2).toString() === '\r\n') body = body.subarray(0, body.length - 2);
      const name = (head.match(/name="([^"]*)"/i) || [])[1];
      const fname = (head.match(/filename="([^"]*)"/i) || [])[1];
      if (name) {
        if (fname !== undefined) { if (body.length) file = { name, filename: fname, data: Buffer.from(body) }; }
        else fields.append(name, body.toString('utf8'));
      }
    }
    pos = next;
  }
  return { fields, file };
}

function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject(new Error('zu groß')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function imageKind(b) {
  if (b.length > 8 && b[0] === 0x89 && b.subarray(1, 4).toString() === 'PNG') return 'png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length > 4 && (b.subarray(0, 4).toString('hex') === '49492a00' || b.subarray(0, 4).toString('hex') === '4d4d002a')) return 'tif';
  if (b.length > 2 && b.subarray(0, 2).toString() === 'BM') return 'bmp';
  if (b.length > 5 && b.subarray(0, 5).toString() === '%PDF-') return 'pdf';
  return null;
}

let tesseractOk = null;
function tesseractAvailable() {
  return new Promise((resolve) => {
    if (tesseractOk !== null && tesseractOk) return resolve(true);
    execFile('tesseract', ['--version'], { timeout: 10000 }, (err) => { tesseractOk = !err; resolve(tesseractOk); });
  });
}

function run(cmd, args, timeout = 90000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}
let pdfOk = null;
async function pdfAvailable() {
  if (pdfOk) return true;
  try { await run('pdftotext', ['-v'], 10000).catch((e) => { if (e.code === 'ENOENT') throw e; }); pdfOk = true; } catch { pdfOk = false; }
  return pdfOk;
}

async function runOcr(data, kind) {
  const base = path.join(os.tmpdir(), `ocr-${crypto.randomBytes(8).toString('hex')}`);
  const f = `${base}.${kind}`;
  fs.writeFileSync(f, data, { mode: 0o600 });
  const pages = []; const out = [];
  try {
    if (kind !== 'pdf') return await run('tesseract', [f, 'stdout', '-l', 'deu', '--psm', '6']);
    // Erst den Text im PDF lesen. Fehlt er (Scan), werden die Seiten zu Bildern und erkannt.
    const direct = (await run('pdftotext', ['-layout', '-l', '20', f, '-'])).trim();
    if (direct.replace(/\s/g, '').length >= 40) return direct;
    await run('pdftoppm', ['-r', '200', '-l', '10', '-png', f, base]);
    for (const n of fs.readdirSync(os.tmpdir()).filter((x) => x.startsWith(path.basename(base) + '-') && x.endsWith('.png')).sort()) {
      const p = path.join(os.tmpdir(), n); pages.push(p);
      out.push(await run('tesseract', [p, 'stdout', '-l', 'deu', '--psm', '6']));
    }
    return out.join('\n');
  } finally {
    for (const p of [f, ...pages]) { try { fs.unlinkSync(p); } catch { /* schon weg */ } }
    try { for (const n of fs.readdirSync(os.tmpdir())) if (n.startsWith(path.basename(base))) fs.unlinkSync(path.join(os.tmpdir(), n)); } catch { /* egal */ }
  }
}

// Zeilen mit Datum und zwei Uhrzeiten finden
function findTimes(text, defaultYear) {
  const out = [];
  for (const raw of String(text).split('\n')) {
    let line = raw.replace(/[|]/g, ' ');
    const dm = line.match(/\b(\d{1,2})\.\s?(\d{1,2})\.(?:(\d{4})|(\d{2})(?![\d:]))?(?!\d)/);
    if (!dm) continue;
    let y = dm[3] ? Number(dm[3]) : dm[4] ? Number(dm[4]) : defaultYear;
    if (y < 100) y += 2000;
    const date = `${y}-${String(dm[2]).padStart(2, '0')}-${String(dm[1]).padStart(2, '0')}`;
    if (!isDate(date)) continue;
    line = line.replace(dm[0], ' ');
    const times = [];
    for (const t of line.matchAll(/\b([01]?\d|2[0-4])\s?[:;.]\s?([0-5]\d)\b/g)) {
      const h = Number(t[1]); if (h === 24 && t[2] !== '00') continue;
      times.push(`${String(h).padStart(2, '0')}:${t[2]}`);
    }
    if (times.length < 2) continue;
    out.push({ date, from: times[0], to: times[1], line: raw.trim().slice(0, 120) });
  }
  return out;
}

function stampPlus(date, time, dayShift) {
  const d = dayShift ? addDays(date, 1) : date;
  return `${d}T${time === '24:00' ? '00:00' : time}`;
}

const fold = (t) => String(t).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ß/g, 'ss');

// Dienstplan-Zeilen: Datum, Name der Assistenz, optional zwei Uhrzeiten
function findShifts(text, defaultYear, users, defStart, defEnd) {
  const out = [];
  let carry = null; // Datum aus der Vorzeile, falls Name in der Folgezeile steht
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/[|]/g, ' ');
    const dates = [];
    let rest = line;
    for (const dm of line.matchAll(/\b(\d{1,2})\.\s?(\d{1,2})\.(?:(\d{4})|(\d{2})(?![\d:]))?(?!\d)/g)) {
      let y = dm[3] ? Number(dm[3]) : dm[4] ? Number(dm[4]) : defaultYear;
      if (y < 100) y += 2000;
      const d = `${y}-${String(dm[2]).padStart(2, '0')}-${String(dm[1]).padStart(2, '0')}`;
      if (isDate(d)) { dates.push(d); rest = rest.replace(dm[0], ' '); }
    }
    const f = fold(rest);
    const hits = users.filter((u) => {
      const full = fold(u.name); const first = full.split(/\s+/)[0];
      return f.includes(full) || (first.length >= 3 && new RegExp(`(^|[^a-z])${first.replace(/[^a-z]/g, '')}([^a-z]|$)`).test(f));
    });
    const times = [];
    for (const t of rest.matchAll(/\b([01]?\d|2[0-4])\s?[:;.]\s?([0-5]\d)\b/g)) {
      const h = Number(t[1]); if (h === 24 && t[2] !== '00') continue;
      times.push(`${String(h).padStart(2, '0')}:${t[2]}`);
    }
    const useDates = dates.length ? dates : (hits.length === 1 && carry ? carry : []);
    if (hits.length === 1 && useDates.length) {
      for (const d of useDates) out.push({ date: d, user: hits[0], start: times[0] || defStart, end: times[1] || defEnd, line: raw.trim().slice(0, 120), timed: times.length >= 2 });
      carry = null;
    } else carry = dates.length && !hits.length ? dates : null;
  }
  return out;
}

route('GET', '/ocr', { auth: true }, async (ctx, req, res) => {
  const u = ctx.session.user;
  const ok = await tesseractAvailable();
  const pdf = await pdfAvailable();
  let body = `<p class="hint">Fotos und PDFs werden vollständig auf diesem Gerät gelesen. Die Datei wird nicht gespeichert und an niemanden gesendet. Nach dem Lesen ist sie gelöscht, nur der erkannte Text erscheint hier auf der Seite.</p>`;
  if (!ok) body += `<div class="flash error" role="alert">Tesseract ist im Moment nicht installiert. Die App installiert es beim Start. Das braucht kurz Internet. Starte die App in Umbrel einmal neu, wenn es dauerhaft fehlt.</div>`;
  else if (!pdf) body += `<div class="flash error" role="alert">Die PDF-Unterstützung ist im Moment nicht installiert. Fotos gehen trotzdem. Ein Neustart der App mit Internet installiert sie.</div>`;
  const who = u.role === 'admin'
    ? `<label for="uid">Stundenzettel für welche Person?</label><select id="uid" name="user_id">${userOptions('')}</select>
<fieldset><legend>Was ist das für ein Dokument?</legend><div class="check">
<label><input type="radio" name="art" value="dienstplan" checked> Dienstplan (Dienste werden angelegt)</label>
<label><input type="radio" name="art" value="zeiten"> Stundenzettel (Zeiten werden eingetragen)</label></div></fieldset>`
    : `<input type="hidden" name="user_id" value="${u.id}"><input type="hidden" name="art" value="zeiten">`;
  body += `<form method="post" action="/ocr" enctype="multipart/form-data" class="card">${csrfField(ctx)}${who}
<label for="img">Foto, Scan oder PDF</label>
<input type="file" id="img" name="img" accept="application/pdf,image/png,image/jpeg,image/tiff,image/bmp" required>
<p class="meta">Erlaubt sind PDF, JPG, PNG, TIFF und BMP bis 12 MB. PDFs mit Text werden direkt gelesen, gescannte PDFs bis 10 Seiten per Texterkennung. iPhone-Fotos im HEIC-Format bitte vorher als JPG speichern.</p>
<div class="row"><div><label for="jahr">Jahr, falls im Dokument keins steht</label>
<input type="number" id="jahr" name="jahr" value="${today().slice(0, 4)}" min="2020" max="2100"></div>
${u.role === 'admin' ? `<div><label for="ds">Beginn, falls im Dienstplan keine Zeit steht</label><input type="time" id="ds" name="def_start" value="08:00"></div>
<div><label for="de">Ende, falls im Dienstplan keine Zeit steht</label><input type="time" id="de" name="def_end" value="08:00"></div>` : ''}</div>
<button type="submit"${ok ? '' : ' disabled'}>Einlesen</button></form>
<p class="meta">Dienstplan: gelesen werden Zeilen mit einem Datum und dem Namen einer Assistenz, zum Beispiel „05.12. Anna“ oder „05.12. 08:00 08:00 Anna“. Stundenzettel: Zeilen mit einem Datum und zwei Uhrzeiten. Du prüfst jeden Vorschlag, bevor etwas angelegt wird.</p>`;
  sendHtml(res, layout(ctx, 'Foto oder PDF einlesen', body, '/ocr'));
});

route('POST', '/ocr', { auth: true, noCsrf: true, multipart: true }, async (ctx, req, res) => {
  const u = ctx.session.user;
  const csrfGiven = Buffer.from(String(ctx.form.get('csrf') || '')); const csrfWant = Buffer.from(ctx.session.csrf);
  if (csrfGiven.length !== csrfWant.length || !crypto.timingSafeEqual(csrfGiven, csrfWant)) {
    return sendHtml(res, layout(ctx, 'Sitzung abgelaufen', '<p>Bitte lade die Seite neu und versuche es noch einmal.</p>', ''), 400);
  }
  const art = u.role === 'admin' && ctx.form.get('art') === 'dienstplan' ? 'dienstplan' : 'zeiten';
  const uid = u.role === 'admin' ? Number(ctx.form.get('user_id')) : u.id;
  const target = db.prepare("SELECT id, name FROM users WHERE id = ? AND role = 'assistant' AND active = 1").get(uid);
  const kind = ctx.file ? imageKind(ctx.file.data) : null;
  if ((art === 'zeiten' && !target) || !kind) { setFlash(ctx, 'error', 'Bitte ein Dokument im Format PDF, JPG, PNG, TIFF oder BMP auswählen.'); return redirect(res, '/ocr'); }
  if (!(await tesseractAvailable()) || (kind === 'pdf' && !(await pdfAvailable()))) { setFlash(ctx, 'error', 'Die Texterkennung oder die PDF-Unterstützung ist gerade nicht verfügbar.'); return redirect(res, '/ocr'); }
  let text;
  try { text = await runOcr(ctx.file.data, kind); } catch (e) { console.error('OCR', e.message); setFlash(ctx, 'error', 'Die Datei konnte nicht gelesen werden.'); return redirect(res, '/ocr'); }
  ctx.file = null;
  const year = Math.min(2100, Math.max(2020, Number(ctx.form.get('jahr')) || Number(today().slice(0, 4))));
  let body = '';
  if (art === 'dienstplan') {
    const users = db.prepare("SELECT id, name FROM users WHERE role = 'assistant' AND active = 1 ORDER BY name").all();
    const ds = isTime(clean(ctx.form.get('def_start'), 5)) ? clean(ctx.form.get('def_start'), 5) : '08:00';
    const de = isTime(clean(ctx.form.get('def_end'), 5)) ? clean(ctx.form.get('def_end'), 5) : '08:00';
    const found = findShifts(text, year, users, ds, de);
    body += `<p class="meta">Die Datei ist bereits gelöscht.</p>`;
    if (found.length) {
      body += `<form method="post" action="/ocr/dienste">${csrfField(ctx)}<input type="hidden" name="n" value="${found.length}">
<table><thead><tr><th>Anlegen</th><th>Datum</th><th>Assistenz</th><th>Beginn</th><th>Ende</th><th>Hinweis</th><th>Gelesene Zeile</th></tr></thead><tbody>`;
      found.forEach((f, i) => {
        const dup = db.prepare('SELECT 1 FROM shifts WHERE user_id = ? AND date = ?').get(f.user.id, f.date);
        body += `<tr><td><input type="checkbox" name="on${i}" value="1"${dup ? '' : ' checked'} aria-label="Zeile ${i + 1} anlegen"></td>
<td><input type="date" name="date${i}" value="${esc(f.date)}" aria-label="Datum ${i + 1}"></td>
<td><select name="user${i}" aria-label="Assistenz ${i + 1}">${userOptions(f.user.id)}</select></td>
<td><input type="time" name="start${i}" value="${esc(f.start)}" aria-label="Beginn ${i + 1}"></td>
<td><input type="time" name="end${i}" value="${esc(f.end)}" aria-label="Ende ${i + 1}"></td>
<td>${dup ? '<span class="late">Diese Person hat an dem Tag schon einen Dienst</span>' : (f.timed ? '' : 'Standardzeiten')}</td><td>${esc(f.line)}</td></tr>`;
      });
      body += `</tbody></table><button type="submit" class="good">Markierte Dienste anlegen</button></form>`;
    } else {
      body += `<div class="flash error" role="alert">Ich habe keine Zeile mit Datum und dem Namen einer Assistenz gefunden. Prüfe den erkannten Text unten. Steht der Plan als Raster mit Tagen in den Spalten, schick mir ein Beispiel, dann passe ich das Lesen an.</div>`;
    }
  } else {
    const found = findTimes(text, year);
    body += `<p class="meta">Erkannt für <strong>${esc(target.name)}</strong>. Die Datei ist bereits gelöscht.</p>`;
    if (found.length) {
      body += `<form method="post" action="/ocr/uebernehmen">${csrfField(ctx)}<input type="hidden" name="user_id" value="${target.id}"><input type="hidden" name="n" value="${found.length}">
<table><thead><tr><th>Übernehmen</th><th>Datum</th><th>Beginn</th><th>Ende</th><th>Pause (Min.)</th><th>Dienst im Plan</th><th>Gelesene Zeile</th></tr></thead><tbody>`;
      found.forEach((f, i) => {
        const next = f.to <= f.from;
        const sh = db.prepare('SELECT * FROM shifts WHERE user_id = ? AND date = ? ORDER BY start, id LIMIT 1').get(target.id, f.date);
        body += `<tr><td><input type="checkbox" name="on${i}" value="1"${sh ? ' checked' : ''} aria-label="Zeile ${i + 1} übernehmen"></td>
<td>${esc(fullDate(f.date))}</td>
<td><input type="datetime-local" name="start${i}" value="${esc(stampPlus(f.date, f.from, false))}" aria-label="Beginn ${i + 1}"></td>
<td><input type="datetime-local" name="end${i}" value="${esc(stampPlus(f.date, f.to, next))}" aria-label="Ende ${i + 1}"></td>
<td><input type="number" name="pause${i}" value="0" min="0" max="1440" style="max-width:5rem" aria-label="Pause ${i + 1}"></td>
<td>${sh ? esc(shiftLine(sh)) : '<span class="late">kein Dienst an diesem Tag</span>'}</td><td>${esc(f.line)}</td></tr>`;
      });
      body += `</tbody></table><button type="submit" class="good">Markierte Zeilen übernehmen</button></form>`;
    } else {
      body += `<div class="flash error" role="alert">Ich habe keine Zeile mit Datum und zwei Uhrzeiten gefunden. Ein gerades, gut beleuchtetes Foto oder ein PDF mit Text hilft.</div>`;
    }
  }
  body += `<h2>Erkannter Text</h2><pre class="ocr">${esc(text.trim() || '(nichts erkannt)')}</pre><p><a href="/ocr">Weitere Datei einlesen</a></p>`;
  sendHtml(res, layout(ctx, 'Einlesen: Ergebnis', body, '/ocr'));
});

route('POST', '/ocr/dienste', { auth: true, admin: true }, (ctx, req, res) => {
  const n = Math.min(400, Number(ctx.form.get('n')) || 0);
  let done = 0; const skipped = [];
  db.exec('BEGIN');
  try {
    for (let i = 0; i < n; i++) {
      if (ctx.form.get(`on${i}`) !== '1') continue;
      const d = clean(ctx.form.get(`date${i}`), 10); const st = clean(ctx.form.get(`start${i}`), 5); const en = clean(ctx.form.get(`end${i}`), 5);
      const uid = Number(ctx.form.get(`user${i}`));
      if (!isDate(d) || !isTime(st) || !isTime(en) || !db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'assistant' AND active = 1").get(uid)) { skipped.push(`Zeile ${i + 1}: ungültige Eingabe`); continue; }
      if (db.prepare('SELECT 1 FROM shifts WHERE user_id = ? AND date = ?').get(uid, d)) { skipped.push(`Zeile ${i + 1}: Person hat am ${deDate(d)} schon einen Dienst`); continue; }
      db.prepare('INSERT INTO shifts (date, start, "end", user_id, note) VALUES (?, ?, ?, ?, ?)').run(d, st, en, uid, '');
      done++;
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  setFlash(ctx, skipped.length ? 'error' : 'ok', `${done} ${done === 1 ? 'Dienst' : 'Dienste'} angelegt.${skipped.length ? ' Nicht angelegt: ' + skipped.join('; ') + '.' : ''}`);
  redirect(res, '/dienstplan');
});

route('POST', '/ocr/uebernehmen', { auth: true }, (ctx, req, res) => {
  const u = ctx.session.user;
  const uid = u.role === 'admin' ? Number(ctx.form.get('user_id')) : u.id;
  const n = Math.min(100, Number(ctx.form.get('n')) || 0);
  let done = 0; const skipped = [];
  for (let i = 0; i < n; i++) {
    if (ctx.form.get(`on${i}`) !== '1') continue;
    const a = clean(ctx.form.get(`start${i}`), 16); const e = clean(ctx.form.get(`end${i}`), 16);
    const pause = intIn(ctx.form.get(`pause${i}`));
    if (!isStamp(a) || !isStamp(e) || pause === null) { skipped.push(`Zeile ${i + 1}: ungültige Eingabe`); continue; }
    const na = toStamp(a); const ne = toStamp(e);
    const ist = Math.round((localToMs(ne) - localToMs(na)) / 60000);
    if (ist <= 0 || ist > 72 * 60 || pause > ist) { skipped.push(`Zeile ${i + 1}: Zeiten passen nicht zusammen`); continue; }
    const s = db.prepare('SELECT * FROM shifts WHERE user_id = ? AND date = ? ORDER BY start, id LIMIT 1').get(uid, na.slice(0, 10));
    if (!s) { skipped.push(`Zeile ${i + 1}: kein Dienst am ${deDate(na.slice(0, 10))}`); continue; }
    if (u.role !== 'admin' && (s.confirmed || s.act_start)) { skipped.push(`Zeile ${i + 1}: für den ${deDate(s.date)} gibt es schon Zeiten`); continue; }
    const before = `${s.act_start || '–'} bis ${s.act_end || '–'}, Pause ${s.pause_min}, Bereitschaft ${s.bereit_min}`;
    db.prepare('UPDATE shifts SET act_start = ?, act_end = ?, pause_min = ?, confirmed = ? WHERE id = ?')
      .run(na, ne, pause, u.role === 'admin' ? s.confirmed : 0, s.id);
    logTime(s.id, u.id, 'Per Texterkennung übernommen', `vorher: ${before}; jetzt: ${na} bis ${ne}, Pause ${pause}`);
    done++;
  }
  setFlash(ctx, skipped.length ? 'error' : 'ok', `${done} Dienst(e) übernommen.${skipped.length ? ' Nicht übernommen: ' + skipped.join('; ') + '.' : ''}`);
  redirect(res, '/zeiten');
});

// ---------- Server ----------
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 100000) { reject(new Error('zu groß')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200); return res.end('ok'); }
    const hasUsers = !!db.prepare('SELECT 1 FROM users LIMIT 1').get();
    const session = getSession(req);
    const ctx = { session, flash: null, form: new URLSearchParams() };
    if (session && session.flash) { ctx.flash = session.flash; db.prepare('UPDATE sessions SET flash = NULL WHERE token = ?').run(session.token); }
    if (req.method === 'POST') {
      const ct = String(req.headers['content-type'] || '');
      if (url.pathname === '/ocr' && ct.startsWith('multipart/form-data')) {
        const bnd = (ct.match(/boundary=("?)([^";]+)\1/) || [])[2];
        if (!bnd) return sendHtml(res, '<!doctype html><meta charset="utf-8"><p>Ungültige Anfrage.</p>', 400);
        const parsed = parseMultipart(await readRaw(req, OCR_MAX + 65536), bnd);
        ctx.form = parsed.fields; ctx.file = parsed.file;
      } else ctx.form = new URLSearchParams(await readBody(req));
    }

    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.re);
      if (!m) continue;
      if (!hasUsers && url.pathname !== '/einrichten') return redirect(res, '/einrichten');
      if (r.opts.auth && !session) return redirect(res, '/anmelden', session ? {} : { 'Set-Cookie': cookieHeader('', 0) });
      if (r.opts.admin && (!session || session.user.role !== 'admin')) {
        return sendHtml(res, layout(ctx, 'Kein Zugriff', '<p>Dafür fehlt dir die Berechtigung.</p>', ''), 403);
      }
      if (req.method === 'POST' && session && !r.opts.noCsrf) {
        const given = Buffer.from(String(ctx.form.get('csrf') || ''));
        const want = Buffer.from(session.csrf);
        if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
          return sendHtml(res, layout(ctx, 'Sitzung abgelaufen', '<p>Die Seite war zu lange offen. Bitte lade sie neu und versuche es noch einmal.</p>', ''), 400);
        }
      }
      if (session) tick();
      return await r.handler(ctx, req, res, m);
    }
    if (!hasUsers) return redirect(res, '/einrichten');
    sendHtml(res, layout(ctx, 'Seite nicht gefunden', '<p>Diese Seite gibt es nicht. <a href="/">Zur Startseite</a></p>', ''), 404);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendHtml(res, '<!doctype html><meta charset="utf-8"><title>Fehler</title><p>Es ist ein Fehler aufgetreten. Bitte versuche es noch einmal.</p>', 500);
  }
});

setInterval(() => { try { tick(); } catch (e) { console.error(e); } }, 10 * 60 * 1000).unref();
server.listen(PORT, '0.0.0.0', () => console.log(`Aufgabenplan läuft auf Port ${PORT}`));
module.exports = { server, db, tick, assigneeFor, addInterval, addMonths };
