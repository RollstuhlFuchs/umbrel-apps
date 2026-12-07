'use strict';
// Dienst- und Aufgabenplan für die Assistenz.
// Keine externen Pakete nötig: nur Node.js (ab Version 22.13) mit eingebauter SQLite-Datenbank.

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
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
`);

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
:root{--fg:#111;--bg:#fff;--muted:#444;--line:#767676;--accent:#0b4f8a;--accent-fg:#fff;--ok:#0a5c2b;--bad:#a30d0d;--card:#f4f6f8}
*{box-sizing:border-box}
body{margin:0;font:1.125rem/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--fg);background:var(--bg)}
a{color:var(--accent)}
:focus-visible{outline:3px solid #ff9f0a;outline-offset:2px}
.skip{position:absolute;left:-999px;top:0;background:#000;color:#fff;padding:.6rem 1rem;z-index:10}
.skip:focus{left:0}
header.site{background:var(--accent);color:var(--accent-fg);padding:.75rem 1rem}
header.site strong{font-size:1.2rem}
nav ul{list-style:none;margin:.5rem 0 0;padding:0;display:flex;flex-wrap:wrap;gap:.5rem}
nav a{display:inline-block;color:#fff;border:2px solid #fff;border-radius:.5rem;padding:.4rem .8rem;text-decoration:none;min-height:2.75rem}
nav a[aria-current=page]{background:#fff;color:var(--accent);font-weight:700}
nav form{display:inline}
nav button{background:transparent;color:#fff;border:2px solid #fff;border-radius:.5rem;padding:.4rem .8rem;font:inherit;min-height:2.75rem;cursor:pointer}
main{max-width:60rem;margin:0 auto;padding:1rem}
h1{font-size:1.75rem;margin:.5rem 0 1rem}
h2{font-size:1.4rem;margin:2rem 0 .75rem}
h3{font-size:1.15rem;margin:0 0 .25rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:.6rem;padding:1rem;margin:0 0 1rem}
.meta{color:var(--muted);margin:.1rem 0}
.hint{border-left:5px solid var(--accent);padding:.25rem .75rem;margin:.5rem 0;background:#fff}
label{display:block;font-weight:600;margin:.75rem 0 .25rem}
input[type=text],input[type=password],input[type=date],input[type=time],input[type=number],select,textarea{width:100%;max-width:32rem;font:inherit;padding:.55rem .6rem;border:2px solid var(--line);border-radius:.4rem;background:#fff;color:var(--fg);min-height:2.75rem}
textarea{min-height:5rem}
.row{display:flex;flex-wrap:wrap;gap:1rem}
.row>div{flex:1 1 11rem}
.row input,.row select{max-width:none}
fieldset{border:2px solid var(--line);border-radius:.5rem;margin:.75rem 0;padding:.5rem .9rem}
legend{font-weight:600;padding:0 .3rem}
.check label{display:inline-flex;align-items:center;gap:.4rem;font-weight:400;margin:.25rem 1rem .25rem 0}
.check input{width:1.4rem;height:1.4rem}
button,.btn{font:inherit;font-weight:600;border:2px solid var(--accent);background:var(--accent);color:var(--accent-fg);border-radius:.5rem;padding:.55rem 1.1rem;min-height:2.75rem;cursor:pointer;margin:.5rem .5rem 0 0;text-decoration:none;display:inline-block}
button.secondary{background:#fff;color:var(--accent)}
button.danger{background:#fff;color:var(--bad);border-color:var(--bad)}
button.good{background:var(--ok);border-color:var(--ok)}
.flash{padding:.75rem 1rem;border-radius:.5rem;margin:0 0 1rem;border:2px solid var(--ok);background:#e8f5ec}
.flash.error{border-color:var(--bad);background:#fbeaea}
.tag{display:inline-block;border:1px solid var(--line);border-radius:1rem;padding:0 .6rem;background:#fff;font-size:1rem}
.late{color:var(--bad);font-weight:700}
.pager{display:flex;gap:1rem;align-items:center;flex-wrap:wrap}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;border-bottom:1px solid var(--line);padding:.5rem .4rem;vertical-align:top}
@media (prefers-color-scheme:dark){:root{--fg:#f2f2f2;--bg:#111;--muted:#c4c4c4;--line:#8a8a8a;--accent:#7db7f0;--accent-fg:#06233f;--ok:#6fd39a;--bad:#ff8f8f;--card:#1c1f22}
input[type=text],input[type=password],input[type=date],input[type=time],input[type=number],select,textarea,.hint,.tag,button.secondary,button.danger{background:#111;color:var(--fg)}
header.site{background:#16324f;color:#fff}nav a,nav button{color:#fff;border-color:#fff}nav a[aria-current=page]{background:#fff;color:#16324f}
.flash{background:#14291d}.flash.error{background:#341616}}
`;

function layout(ctx, title, body, current) {
  const u = ctx.session && ctx.session.user;
  const items = [];
  if (u) {
    if (u.role === 'admin') {
      items.push(['/', 'Aufgaben'], ['/wiederkehrend', 'Wiederkehrend'], ['/dienstplan', 'Dienstplan'], ['/assistenz', 'Assistenz']);
    } else {
      items.push(['/', 'Meine Aufgaben']);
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
  let body = '<h2>Offene Aufgaben für dich</h2>';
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
route('GET', '/dienstplan', { auth: true, admin: true }, (ctx, req, res) => {
  const q = new URL(req.url, 'http://x').searchParams.get('monat');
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
  for (const s of shifts) {
    body += `<article class="card"><h3>${esc(fullDate(s.date))}: ${esc(s.name)}</h3>
<p class="meta">${esc(shiftTime(s))}${s.note ? ` · ${esc(s.note)}` : ''}</p>
<form method="post" action="/dienstplan/${s.id}/aendern">${csrfField(ctx)}<input type="hidden" name="monat" value="${month}">
<div class="row"><div><label for="p${s.id}">Assistenz</label><select id="p${s.id}" name="user_id">${userOptions(s.user_id)}</select></div>
<div><label for="b${s.id}">Beginn</label><input type="time" id="b${s.id}" name="start" value="${esc(s.start)}" required></div>
<div><label for="e${s.id}">Ende</label><input type="time" id="e${s.id}" name="end" value="${esc(s.end)}" required></div></div>
<label for="n${s.id}">Notiz (freiwillig)</label><input type="text" id="n${s.id}" name="note" value="${esc(s.note)}" maxlength="120">
<button type="submit">Speichern</button>
<button type="submit" class="danger" formaction="/dienstplan/${s.id}/loeschen">Dienst löschen</button></form></article>`;
  }
  if (shifts.length) {
    const st = shifts[0].start; const en = shifts[0].end;
    body += `<h2>Uhrzeiten aller Dienste im ${esc(monthName)} ändern</h2><form method="post" action="/dienstplan/zeiten" class="card">${csrfField(ctx)}<input type="hidden" name="monat" value="${month}">
<div class="row"><div><label for="z-start">Beginn</label><input type="time" id="z-start" name="start" value="${esc(st)}" required></div>
<div><label for="z-end">Ende</label><input type="time" id="z-end" name="end" value="${esc(en)}" required></div></div>
<p class="meta">Ist das Ende gleich oder früher als der Beginn, endet der Dienst am Folgetag (zum Beispiel 08:00 bis 08:00 für 24 Stunden).</p>
<button type="submit">Für alle Dienste im Monat übernehmen</button></form>`;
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
    if (req.method === 'POST') ctx.form = new URLSearchParams(await readBody(req));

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
      return r.handler(ctx, req, res, m);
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
