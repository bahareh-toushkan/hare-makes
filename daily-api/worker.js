// 하루 기록 페이지 API (Cloudflare Worker). 파일 하나, 빌드 없음. 의뢰인 확인 페이지(review-api)와는 Worker·DB·버킷이 모두 따로다.
//
// 바인딩 (wrangler.toml)
//   DB              D1 데이터베이스. 표는 첫 요청 때 스스로 만든다.
//   PHOTOS          R2 버킷. 사진. 공개 주소 없이 이 Worker를 거쳐서만 나간다.
//   SESSION_SECRET  비밀값. 로그인 토큰과 사진 주소 서명에 쓴다.
//   ADMIN_TOKEN     비밀값. 관리 도구(scripts/daily.py)만 안다.
//   ALLOWED_ORIGINS 변수. 이 API를 부를 수 있는 사이트 주소, 쉼표로 구분.
//
// 역할: kid(기록하는 사람) = 기록·사진·플랜 체크·다음 날 일정 요청, coach(플랜 짜는 사람) = 플랜 저장·요청 승인. 둘 다 모든 내용을 읽는다.
// 날짜: 이란 시간(UTC+3:30, 서머타임 없음)으로 새벽 4시에 하루가 바뀐다. 00:30에 잔 것은 전날 기록이다.

const TZ_MIN = 210;                // 이란 표준시
const DAY_CUT_MIN = 240;           // 하루가 바뀌는 시각 (04:00)
const SESSION_DAYS = 30;
const PHOTO_URL_HOURS = 12;
const MAX_NOTE = 1000;
const MAX_ENTRIES_PER_DAY = 200;
const MAX_PHOTO_BYTES = 3 * 1024 * 1024;
const MAX_RANGE_DAYS = 40;
const MAX_BLOCKS = 60;
const BACKFILL_DAYS = 7;           // 며칠 전 기록까지 뒤늦게 넣을 수 있는지
const LOGIN_WINDOW_MIN = 15;
const LOGIN_MAX_FAILS = 8;

const KINDS = ['wake', 'sleep', 'meal', 'study', 'break', 'hobby', 'learn', 'exam', 'note'];
const TIMED = ['study', 'break', 'hobby', 'learn', 'exam'];        // 시작과 끝이 있는 기록
const PLAN_KINDS = ['study', 'break', 'meal', 'hobby', 'learn', 'exam', 'sleep', 'free', 'event'];   // (변경) event = 승인된 요청 일정
const MAX_OPEN_REQUESTS = 10;      // 하루에 넣을 수 있는 요청 수

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS spaces (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, salt TEXT NOT NULL, kid_hash TEXT NOT NULL, coach_hash TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS entries (
     id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL, day TEXT NOT NULL, at TEXT NOT NULL, end_at TEXT,
     kind TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', photo TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS entries_space_day ON entries (space, day, at)`,
  `CREATE TABLE IF NOT EXISTS plans (space TEXT NOT NULL, day TEXT NOT NULL, blocks TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (space, day))`,
  `CREATE TABLE IF NOT EXISTS checks (space TEXT NOT NULL, day TEXT NOT NULL, block TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (space, day, block))`,
  `CREATE TABLE IF NOT EXISTS login_fails (space TEXT NOT NULL, ip TEXT NOT NULL, at TEXT NOT NULL)`,
  // (추가) kid가 전날에 넣는 다음 날 일정 요청. coach가 승인하면 그 날 플랜에 칸으로 들어간다.
  `CREATE TABLE IF NOT EXISTS requests (
     id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL, day TEXT NOT NULL, start_hm TEXT NOT NULL, end_hm TEXT NOT NULL,
     title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, decided_at TEXT)`
];
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  schemaReady = true;
}

// ── 작은 도구 ────────────────────────────────────────────────────────────────
const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const unhex = s => new Uint8Array(s.match(/../g).map(h => parseInt(h, 16)));
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}
async function hashCode(code, saltHex) {
  const key = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unhex(saltHex), iterations: 100000 }, key, 256));
}
const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;      // 페이지 id: plan-ab12cd34
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const HM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const PHOTO_RE = /^\d+-[a-f0-9]{16}\.jpg$/;

/** 그 시각이 속한 '하루'(이란 시간, 새벽 4시 기준)의 날짜 YYYY-MM-DD */
const dayOf = ms => new Date(ms + (TZ_MIN - DAY_CUT_MIN) * 60000).toISOString().slice(0, 10);
const validDay = d => DAY_RE.test(d || '') && !Number.isNaN(Date.parse(d + 'T00:00:00Z'));
const text = (v, max) => { const s = typeof v === 'string' ? v.trim() : ''; if (s.length > max) throw new HttpError(400, 'too_long'); return s; };

// ── 응답 도우미 ──────────────────────────────────────────────────────────────
function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const h = { Vary: 'Origin' };
  if (allowed.includes(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
    h['Access-Control-Allow-Methods'] = 'GET, POST, PUT, OPTIONS';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}
const json = (body, status, extra) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', ...extra }
});
class HttpError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }

// ── 인증 ─────────────────────────────────────────────────────────────────────
async function sessionToken(env, space, role, hash, exp) {
  return `${role}.${exp}.${await hmac(env.SESSION_SECRET, `session:${space}:${role}:${exp}:${hash}`)}`;   // 코드를 바꾸면 예전 토큰은 무효
}
/** 토큰을 확인하고 { row, role }을 돌려준다. roles를 주면 그 역할만 통과. */
async function requireSession(request, env, space, roles) {
  if (!ID_RE.test(space || '')) throw new HttpError(401, 'auth');
  const row = await env.DB.prepare('SELECT * FROM spaces WHERE id = ?').bind(space).first();
  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const [role, exp, sig] = token.split('.');
  if (!row || !sig || !['kid', 'coach'].includes(role) || !(Number(exp) > Date.now())) throw new HttpError(401, 'auth');
  if (Number(exp) > Date.now() + SESSION_DAYS * 86400000) throw new HttpError(401, 'auth');
  const good = await sessionToken(env, space, role, role === 'kid' ? row.kid_hash : row.coach_hash, exp);
  if (!safeEqual(good, token)) throw new HttpError(401, 'auth');
  if (roles && !roles.includes(role)) throw new HttpError(403, 'forbidden');
  return { row, role };
}
function requireAdmin(request, env) {
  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!env.ADMIN_TOKEN || !safeEqual(token, env.ADMIN_TOKEN)) throw new HttpError(401, 'auth');
}

async function login(request, env) {
  const { space, code } = await request.json().catch(() => ({}));
  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (!ID_RE.test(space || '') || typeof code !== 'string' || !code || code.length > 200) throw new HttpError(401, 'auth');
  const since = new Date(Date.now() - LOGIN_WINDOW_MIN * 60000).toISOString();
  const fails = await env.DB.prepare('SELECT COUNT(*) AS n FROM login_fails WHERE space = ? AND ip = ? AND at > ?').bind(space, ip, since).first();
  if (fails.n >= LOGIN_MAX_FAILS) throw new HttpError(429, 'too_many');
  const row = await env.DB.prepare('SELECT * FROM spaces WHERE id = ?').bind(space).first();
  // 없는 페이지도 같은 시간을 들여 계산하고 같은 답을 준다 (주소가 맞는지 알려 주지 않음). 두 코드는 소금이 같아서 한 번만 계산한다.
  const hash = await hashCode(code, row ? row.salt : '00'.repeat(16));
  const role = row && safeEqual(hash, row.kid_hash) ? 'kid' : row && safeEqual(hash, row.coach_hash) ? 'coach' : null;
  if (!role) {
    await env.DB.prepare('INSERT INTO login_fails (space, ip, at) VALUES (?, ?, ?)').bind(space, ip, new Date().toISOString()).run();
    throw new HttpError(401, 'auth');
  }
  const exp = Date.now() + SESSION_DAYS * 86400000;
  return { token: await sessionToken(env, space, role, hash, String(exp)), exp, role };
}

// ── 읽기 ─────────────────────────────────────────────────────────────────────
async function days(request, env, url) {
  const space = url.searchParams.get('space');
  const { row, role } = await requireSession(request, env, space);
  const from = url.searchParams.get('from'), to = url.searchParams.get('to');
  if (!validDay(from) || !validDay(to) || from > to) throw new HttpError(400, 'bad_request');
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > MAX_RANGE_DAYS) throw new HttpError(400, 'bad_request');
  const nowMs = Date.now(), today = dayOf(nowMs);
  const [e, p, c, q] = await env.DB.batch([
    env.DB.prepare('SELECT id, day, at, end_at, kind, subject, note, photo FROM entries WHERE space = ? AND day >= ? AND day <= ? ORDER BY at, id').bind(space, from, to),
    env.DB.prepare('SELECT day, blocks, updated_at FROM plans WHERE space = ? AND day >= ? AND day <= ?').bind(space, from, to),
    env.DB.prepare('SELECT day, block FROM checks WHERE space = ? AND day >= ? AND day <= ?').bind(space, from, to),
    // (추가) 요청은 보는 주와 상관없이 오늘 이후 것을 모두 준다 (내일이 다음 주일 수 있어서)
    env.DB.prepare('SELECT id, day, start_hm AS start, end_hm AS "end", title, note, status FROM requests WHERE space = ? AND day >= ? ORDER BY day, start_hm, id').bind(space, today)
  ]);
  const exp = Date.now() + PHOTO_URL_HOURS * 3600000;
  const entries = [];
  for (const r of e.results) {
    const photoUrl = r.photo ? `${url.origin}/photo/${space}/${r.photo}?exp=${exp}&sig=${await hmac(env.SESSION_SECRET, `photo:${space}/${r.photo}:${exp}`)}` : null;
    entries.push({ id: r.id, day: r.day, at: r.at, endAt: r.end_at, kind: r.kind, subject: r.subject, note: r.note, photoUrl });
  }
  const plans = {};
  for (const r of p.results) plans[r.day] = { blocks: JSON.parse(r.blocks), done: [], updatedAt: r.updated_at };
  for (const r of c.results) if (plans[r.day]) plans[r.day].done.push(r.block);
  return { now: new Date(nowMs).toISOString(), today, name: row.name, role, entries, plans, requests: q.results };
}

async function photo(request, env, url, space, file) {
  const exp = url.searchParams.get('exp') || '', sig = url.searchParams.get('sig') || '';
  if (!ID_RE.test(space) || !PHOTO_RE.test(file) || !(Number(exp) > Date.now())) return new Response('Forbidden', { status: 403 });
  if (!safeEqual(await hmac(env.SESSION_SECRET, `photo:${space}/${file}:${exp}`), sig)) return new Response('Forbidden', { status: 403 });
  const obj = await env.PHOTOS.get(`${space}/${file}`);
  if (!obj) return new Response('Not found', { status: 404 });
  return new Response(obj.body, { headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(obj.size), 'Cache-Control': 'private, max-age=3600', 'X-Robots-Tag': 'noindex' } });
}

// ── 기록 (kid) ───────────────────────────────────────────────────────────────
/** 기록 시각: 보내지 않으면 지금. 보냈으면 미래가 아니고 너무 오래전이 아닌지 본다. */
function parseAt(v, now) {
  if (v == null || v === '') return now;
  const ms = Date.parse(v);
  if (typeof v !== 'string' || Number.isNaN(ms)) throw new HttpError(400, 'bad_time');
  if (ms > now + 5 * 60000 || ms < now - (BACKFILL_DAYS + 1) * 86400000) throw new HttpError(400, 'bad_time');
  return ms;
}

async function addEntry(request, env) {
  const body = await request.json().catch(() => ({}));
  await requireSession(request, env, body.space, ['kid']);
  if (!KINDS.includes(body.kind)) throw new HttpError(400, 'bad_request');
  const subject = text(body.subject, 60), note = text(body.note, MAX_NOTE);
  const now = Date.now(), at = parseAt(body.at, now);
  const timed = TIMED.includes(body.kind);
  // 시작과 끝을 한 번에 넣는 경우(깜빡하고 나중에 적을 때): endAt이 시작보다 뒤, 24시간 이내
  let endAt = null;
  if (timed && body.endAt != null && body.endAt !== '') {
    endAt = parseAt(body.endAt, now);
    if (endAt <= at || endAt - at > 86400000) throw new HttpError(400, 'bad_time');
  }
  const day = dayOf(at), atISO = new Date(at).toISOString();
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM entries WHERE space = ? AND day = ?').bind(body.space, day).first();
  if (n.n >= MAX_ENTRIES_PER_DAY) throw new HttpError(409, 'day_full');
  const stmts = [];
  // 새 활동을 지금 시작하면, 아직 끝나지 않은 활동은 그 시각에 끝난 것으로 한다 (한 번에 하나만 진행)
  if (timed && !endAt) stmts.push(env.DB.prepare(`UPDATE entries SET end_at = ?1 WHERE space = ?2 AND end_at IS NULL AND kind IN ('study','break','hobby','learn','exam') AND at < ?1`).bind(atISO, body.space));
  // 잠들면 진행 중인 활동도 끝난다
  if (body.kind === 'sleep') stmts.push(env.DB.prepare(`UPDATE entries SET end_at = ?1 WHERE space = ?2 AND end_at IS NULL AND kind IN ('study','break','hobby','learn','exam') AND at < ?1`).bind(atISO, body.space));
  stmts.push(env.DB.prepare('INSERT INTO entries (space, day, at, end_at, kind, subject, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id')
    .bind(body.space, day, atISO, endAt ? new Date(endAt).toISOString() : null, body.kind, subject, note, new Date(now).toISOString()));
  const res = await env.DB.batch(stmts);
  return { ok: true, id: res[res.length - 1].results[0].id, day, at: atISO };
}

async function endEntry(request, env) {
  const body = await request.json().catch(() => ({}));
  await requireSession(request, env, body.space, ['kid']);
  const row = await env.DB.prepare('SELECT * FROM entries WHERE id = ? AND space = ?').bind(Number(body.id) || 0, body.space).first();
  if (!row || !TIMED.includes(row.kind)) throw new HttpError(404, 'not_found');
  if (row.end_at) throw new HttpError(409, 'already_ended');
  const now = Date.now(), end = parseAt(body.at, now), start = Date.parse(row.at);
  if (end <= start || end - start > 86400000) throw new HttpError(400, 'bad_time');
  const endISO = new Date(end).toISOString();
  await env.DB.prepare('UPDATE entries SET end_at = ? WHERE id = ? AND end_at IS NULL').bind(endISO, row.id).run();
  return { ok: true, endAt: endISO };
}

async function deleteEntry(request, env) {
  const body = await request.json().catch(() => ({}));
  await requireSession(request, env, body.space, ['kid']);
  const row = await env.DB.prepare('SELECT * FROM entries WHERE id = ? AND space = ?').bind(Number(body.id) || 0, body.space).first();
  if (!row) throw new HttpError(404, 'not_found');
  await env.DB.prepare('DELETE FROM entries WHERE id = ?').bind(row.id).run();
  if (row.photo) await env.PHOTOS.delete(`${body.space}/${row.photo}`);
  return { ok: true };
}

// 사진 올리기: 기록 하나에 한 장. 화면에서 JPEG로 줄여서 보낸다.
async function putPhoto(request, env, space, id) {
  await requireSession(request, env, space, ['kid']);
  const row = await env.DB.prepare('SELECT * FROM entries WHERE id = ? AND space = ?').bind(Number(id) || 0, space).first();
  if (!row) throw new HttpError(404, 'not_found');
  const buf = await request.arrayBuffer();
  const b = new Uint8Array(buf);
  if (buf.byteLength > MAX_PHOTO_BYTES) throw new HttpError(413, 'too_large');
  if (buf.byteLength < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) throw new HttpError(400, 'bad_photo');   // JPEG만
  const file = `${row.id}-${hex(crypto.getRandomValues(new Uint8Array(8)))}.jpg`;
  await env.PHOTOS.put(`${space}/${file}`, buf, { httpMetadata: { contentType: 'image/jpeg' } });
  await env.DB.prepare('UPDATE entries SET photo = ? WHERE id = ?').bind(file, row.id).run();
  if (row.photo) await env.PHOTOS.delete(`${space}/${row.photo}`);
  return { ok: true };
}

async function check(request, env) {
  const body = await request.json().catch(() => ({}));
  await requireSession(request, env, body.space, ['kid']);
  if (!validDay(body.day) || typeof body.block !== 'string') throw new HttpError(400, 'bad_request');
  const plan = await env.DB.prepare('SELECT blocks FROM plans WHERE space = ? AND day = ?').bind(body.space, body.day).first();
  if (!plan || !JSON.parse(plan.blocks).some(b => b.id === body.block)) throw new HttpError(404, 'not_found');
  if (body.done) await env.DB.prepare('INSERT OR IGNORE INTO checks (space, day, block, at) VALUES (?, ?, ?, ?)').bind(body.space, body.day, body.block, new Date().toISOString()).run();
  else await env.DB.prepare('DELETE FROM checks WHERE space = ? AND day = ? AND block = ?').bind(body.space, body.day, body.block).run();
  return { ok: true };
}

// ── 플랜 (coach) ─────────────────────────────────────────────────────────────
/** 블록 id는 내용에서 만든다: 내용이 그대로인 블록은 플랜을 다시 저장해도 체크가 남는다 */
function setBlockIds(blocks) {
  const seen = new Set();
  for (const b of blocks) {
    let id = `${b.start}-${b.end}-${b.kind}-${b.subject}`;
    while (seen.has(id)) id += '+';
    seen.add(id); b.id = id;
  }
}
/** 하루 안에서의 순서: 새벽 4시가 하루의 시작이다 */
const dayOrder = hm => (Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5)) - DAY_CUT_MIN + 1440) % 1440;

// body.plans = { "2026-12-14": [ { start: "09:00", end: "10:30", kind: "study", subject: "فیزیک", note: "" }, ... ], ... }
// 그 날짜의 플랜을 통째로 바꾼다. 빈 배열이면 그 날 플랜을 지운다.
async function putPlans(request, env) {
  const body = await request.json().catch(() => ({}));
  await requireSession(request, env, body.space, ['coach']);
  const input = body.plans && typeof body.plans === 'object' ? Object.entries(body.plans) : [];
  if (!input.length || input.length > MAX_RANGE_DAYS) throw new HttpError(400, 'bad_request');
  const now = new Date().toISOString(), stmts = [];
  for (const [day, blocks] of input) {
    if (!validDay(day) || !Array.isArray(blocks) || blocks.length > MAX_BLOCKS) throw new HttpError(400, 'bad_plan');
    const clean = blocks.map(b => {
      if (!b || !HM_RE.test(b.start || '') || !HM_RE.test(b.end || '') || !PLAN_KINDS.includes(b.kind)) throw new HttpError(400, 'bad_plan');
      const out = { start: b.start, end: b.end, kind: b.kind, subject: text(b.subject, 60), note: text(b.note, 300) };
      if (Number.isInteger(b.req) && b.req > 0) out.req = b.req;      // (추가) 승인된 요청에서 온 칸이라는 표시
      return out;
    });
    setBlockIds(clean);
    if (clean.length) {
      stmts.push(env.DB.prepare(`INSERT INTO plans (space, day, blocks, updated_at) VALUES (?, ?, ?, ?)
                                 ON CONFLICT (space, day) DO UPDATE SET blocks = excluded.blocks, updated_at = excluded.updated_at`).bind(body.space, day, JSON.stringify(clean), now));
      // 사라진 블록의 체크는 지운다
      const keep = clean.map(b => b.id);
      stmts.push(env.DB.prepare(`DELETE FROM checks WHERE space = ? AND day = ? AND block NOT IN (${keep.map(() => '?').join(',')})`).bind(body.space, day, ...keep));
    } else {
      stmts.push(env.DB.prepare('DELETE FROM plans WHERE space = ? AND day = ?').bind(body.space, day));
      stmts.push(env.DB.prepare('DELETE FROM checks WHERE space = ? AND day = ?').bind(body.space, day));
    }
  }
  await env.DB.batch(stmts);
  return { ok: true, days: input.map(([d]) => d) };
}

// ── 다음 날 일정 요청 ────────────────────────────────────────────────────────
// kid가 오늘(전날) 넣는다 → coach가 승인하면 그 날 플랜에 'event' 칸으로 들어가고, 거절하면 아무 일도 없다.
async function addRequest(request, env) {
  const body = await request.json().catch(() => ({}));
  await requireSession(request, env, body.space, ['kid']);
  if (!HM_RE.test(body.start || '') || !HM_RE.test(body.end || '') || body.start === body.end) throw new HttpError(400, 'bad_time');
  const title = text(body.title, 60), note = text(body.note, 300);
  if (!title) throw new HttpError(400, 'bad_request');
  const now = Date.now(), day = new Date(Date.parse(dayOf(now) + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);   // 언제나 내일
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM requests WHERE space = ? AND day = ?').bind(body.space, day).first();
  if (n.n >= MAX_OPEN_REQUESTS) throw new HttpError(409, 'day_full');
  const r = await env.DB.prepare('INSERT INTO requests (space, day, start_hm, end_hm, title, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id')
    .bind(body.space, day, body.start, body.end, title, note, new Date(now).toISOString()).first();
  return { ok: true, id: r.id, day };
}

// kid는 아직 답을 받지 않은 요청만 지울 수 있다
async function deleteRequest(request, env) {
  const body = await request.json().catch(() => ({}));
  await requireSession(request, env, body.space, ['kid']);
  const r = await env.DB.prepare(`DELETE FROM requests WHERE id = ? AND space = ? AND status = 'pending'`).bind(Number(body.id) || 0, body.space).run();
  if (!r.meta.changes) throw new HttpError(404, 'not_found');
  return { ok: true };
}

async function decideRequest(request, env) {
  const body = await request.json().catch(() => ({}));
  await requireSession(request, env, body.space, ['coach']);
  const row = await env.DB.prepare('SELECT * FROM requests WHERE id = ? AND space = ?').bind(Number(body.id) || 0, body.space).first();
  if (!row) throw new HttpError(404, 'not_found');
  if (row.status !== 'pending') throw new HttpError(409, 'already_decided');
  if (typeof body.approve !== 'boolean') throw new HttpError(400, 'bad_request');
  const now = new Date().toISOString();
  const stmts = [env.DB.prepare(`UPDATE requests SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'`).bind(body.approve ? 'approved' : 'rejected', now, row.id)];
  if (body.approve) {
    // 그 날 플랜에 칸을 넣는다. 플랜이 아직 없으면 이 칸 하나로 만든다. 겹치는 칸은 그대로 둔다 (플랜 짜는 사람이 정리).
    const plan = await env.DB.prepare('SELECT blocks FROM plans WHERE space = ? AND day = ?').bind(body.space, row.day).first();
    const blocks = plan ? JSON.parse(plan.blocks) : [];
    if (blocks.length >= MAX_BLOCKS) throw new HttpError(409, 'day_full');
    blocks.push({ start: row.start_hm, end: row.end_hm, kind: 'event', subject: row.title, note: row.note, req: row.id });
    blocks.sort((a, b) => dayOrder(a.start) - dayOrder(b.start));
    setBlockIds(blocks);
    stmts.push(env.DB.prepare(`INSERT INTO plans (space, day, blocks, updated_at) VALUES (?, ?, ?, ?)
                               ON CONFLICT (space, day) DO UPDATE SET blocks = excluded.blocks, updated_at = excluded.updated_at`).bind(body.space, row.day, JSON.stringify(blocks), now));
  }
  await env.DB.batch(stmts);
  return { ok: true, status: body.approve ? 'approved' : 'rejected' };
}

// ── 관리 (scripts/daily.py) ──────────────────────────────────────────────────
async function putSpace(request, env, id) {
  if (!ID_RE.test(id)) throw new HttpError(400, 'bad_id');
  const { name, kidCode, coachCode } = await request.json().catch(() => ({}));
  const errs = [];
  if (typeof name !== 'string' || !name.trim() || name.length > 60) errs.push('name이 필요합니다 (60자 이내)');
  for (const [k, v] of [['kidCode', kidCode], ['coachCode', coachCode]]) if (typeof v !== 'string' || v.length < 8 || v.length > 200) errs.push(`${k}는 8자 이상`);
  if (kidCode === coachCode) errs.push('kidCode와 coachCode는 서로 달라야 합니다');
  if (errs.length) return json({ error: 'invalid', details: errs }, 400);
  const old = await env.DB.prepare('SELECT * FROM spaces WHERE id = ?').bind(id).first();
  // 두 코드가 그대로면 건드리지 않는다 (바뀌면 다시 로그인해야 하므로)
  let salt = old?.salt, kidHash = old?.kid_hash, coachHash = old?.coach_hash, codesChanged = false;
  if (!old || !safeEqual(await hashCode(kidCode, old.salt), old.kid_hash) || !safeEqual(await hashCode(coachCode, old.salt), old.coach_hash)) {
    salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    kidHash = await hashCode(kidCode, salt); coachHash = await hashCode(coachCode, salt); codesChanged = true;
  }
  const now = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO spaces (id, name, salt, kid_hash, coach_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?)
                        ON CONFLICT (id) DO UPDATE SET name = excluded.name, salt = excluded.salt, kid_hash = excluded.kid_hash, coach_hash = excluded.coach_hash, updated_at = excluded.updated_at`)
    .bind(id, name.trim(), salt, kidHash, coachHash, now).run();
  return json({ ok: true, at: now, created: !old, codesChanged }, 200);
}

// ── 라우터 ───────────────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    const parts = url.pathname.split('/').filter(Boolean);
    const m = request.method;
    try {
      if (m === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) throw new HttpError(500, 'not_configured');
      if (parts[0] === 'photo' && parts.length === 3 && m === 'GET') return await photo(request, env, url, parts[1], parts[2]);
      await ensureSchema(env);
      if (url.pathname === '/login' && m === 'POST') return json(await login(request, env), 200, cors);
      if (url.pathname === '/days' && m === 'GET') return json(await days(request, env, url), 200, cors);
      if (url.pathname === '/entry' && m === 'POST') return json(await addEntry(request, env), 200, cors);
      if (url.pathname === '/entry/end' && m === 'POST') return json(await endEntry(request, env), 200, cors);
      if (url.pathname === '/entry/delete' && m === 'POST') return json(await deleteEntry(request, env), 200, cors);
      if (url.pathname === '/check' && m === 'POST') return json(await check(request, env), 200, cors);
      if (url.pathname === '/plans' && m === 'PUT') return json(await putPlans(request, env), 200, cors);
      if (url.pathname === '/request' && m === 'POST') return json(await addRequest(request, env), 200, cors);
      if (url.pathname === '/request/delete' && m === 'POST') return json(await deleteRequest(request, env), 200, cors);
      if (url.pathname === '/request/decide' && m === 'POST') return json(await decideRequest(request, env), 200, cors);
      if (parts[0] === 'photo' && parts.length === 3 && m === 'PUT') return json(await putPhoto(request, env, parts[1], parts[2]), 200, cors);
      if (parts[0] === 'admin') {
        requireAdmin(request, env);
        if (parts[1] === 'space' && parts.length === 3 && m === 'PUT') return await putSpace(request, env, parts[2]);
      }
      throw new HttpError(404, 'not_found');
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code }, e.status, cors);
      console.error(e);
      return json({ error: 'server' }, 500, cors);
    }
  }
};
