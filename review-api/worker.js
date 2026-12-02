// 의뢰인 확인 페이지 API (Cloudflare Worker). 파일 하나, 빌드 없음 — 대시보드 편집기에 그대로 붙여 넣어도 된다.
//
// 바인딩 (wrangler.toml 또는 대시보드 Settings → Bindings)
//   DB              D1 데이터베이스. 표는 첫 요청 때 스스로 만든다.
//   VIDEOS          R2 버킷. 납품 영상. 공개 주소 없이 이 Worker를 거쳐서만 나간다.
//   SESSION_SECRET  비밀값. 로그인 토큰과 영상 주소 서명에 쓴다.
//   ADMIN_TOKEN     비밀값. 제작자 도구(scripts/review.py)만 안다.
//   ALLOWED_ORIGINS 변수. 이 API를 부를 수 있는 사이트 주소, 쉼표로 구분.
//
// 기록 원칙: 납품·승인·수정 요청의 시각은 모두 이 서버의 시계(UTC)로 찍고, 한 번 쓴 줄은 고치거나 지우지 않는다.

const KST = 9 * 3600 * 1000;
const SESSION_DAYS = 1;   // 비밀번호를 넣은 뒤 그 브라우저에서 다시 묻지 않는 기간
const VIDEO_URL_HOURS = 12;
const MAX_COMMENT = 4000;
const MAX_ADDITIONS = 20;   // 수정 요청 한 번에 덧붙일 수 있는 글 수
const MAX_VOICE_COMMENT = 500;
const MAX_PREVIEW_COMMENTS = 30;   // 중간 확인 영상 하나에 남길 수 있는 의견 수
const MAX_SUBS_BYTES = 200 * 1024;
const MAX_VOICE_CHANGES = 50;   // 인물 한 명의 목소리 선택을 바꿀 수 있는 횟수
const LOGIN_WINDOW_MIN = 15;
const LOGIN_MAX_FAILS = 8;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS projects (
     id TEXT PRIMARY KEY, data TEXT NOT NULL, pass_salt TEXT NOT NULL, pass_hash TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS events (
     id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, episode TEXT NOT NULL, version INTEGER NOT NULL,
     type TEXT NOT NULL, comment TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, lang TEXT NOT NULL DEFAULT '',
     ip TEXT NOT NULL DEFAULT '', ua TEXT NOT NULL DEFAULT '')`,
  `CREATE INDEX IF NOT EXISTS events_project ON events (project, id)`,
  `CREATE TABLE IF NOT EXISTS login_fails (project TEXT NOT NULL, ip TEXT NOT NULL, at TEXT NOT NULL)`,
  // 배우 목소리 선택. 바꿀 때마다 한 줄씩 쌓이고, 인물마다 마지막 줄이 지금의 선택이다. 화별 승인·수정 횟수와는 무관하다.
  `CREATE TABLE IF NOT EXISTS voice_choices (
     id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, character TEXT NOT NULL, choice TEXT NOT NULL,
     comment TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, lang TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '', ua TEXT NOT NULL DEFAULT '')`,
  `CREATE INDEX IF NOT EXISTS voice_choices_project ON voice_choices (project, id)`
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
async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unhex(saltHex), iterations: 100000 }, key, 256));
}
const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;          // 프로젝트 id: satiya-ab12cd34
const FILE_RE = /^[a-z0-9][a-z0-9._-]*\.mp4$/;       // 영상 파일 이름: r1-v1.mp4
const SUBS_RE = /^[a-z0-9][a-z0-9._-]*\.vtt$/;       // 자막 파일 이름: e1-p1.ko.vtt
const SRT_RE = /^[a-z0-9][a-z0-9._-]*\.srt$/;        // 내려받기용 자막 파일 이름: e1-p2.fa-ko.srt
const AUDIO_RE = /^[a-z0-9][a-z0-9._-]*\.mp3$/;      // 목소리 후보 파일 이름: king_1.mp3

/** 납품 시각에서 검수 마감 시각을 구한다: 납품일 다음 날부터 세어 days일째 되는 날의 한국 시간 23:59:59. */
function reviewDeadline(deliveredAtISO, days) {
  const k = new Date(Date.parse(deliveredAtISO) + KST);          // 한국 시간의 달력 날짜를 UTC 필드로 읽는다
  return new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate() + days, 23, 59, 59) - KST).toISOString();
}

// ── 현황 계산 (화면·기록·내보내기가 모두 이 결과를 쓴다) ─────────────────────
function derive(data, events, nowISO) {
  const reviewDays = data.reviewDays ?? 3;
  const freeRevisions = data.freeRevisions ?? 2;
  const episodes = (data.episodes || []).map(ep => {
    const evs = events.filter(e => e.episode === ep.id);
    const uncounted = new Set(ep.uncounted || []);
    const deliveries = (ep.deliveries || []).map(d => {
      const del = evs.find(e => e.type === 'delivered' && e.version === d.version);
      const resp = evs.find(e => e.version === d.version && (e.type === 'approved' || e.type === 'revision_requested'));
      const started = evs.find(e => e.type === 'revision_started' && e.version === d.version);
      return {
        version: d.version, video: d.video, note: d.note || null, subs: d.subs || null, download: !!d.download, subsFile: d.subsFile || null,
        deliveredAt: del ? del.at : null,
        deadline: del ? reviewDeadline(del.at, reviewDays) : null,
        response: resp ? { id: resp.id, type: resp.type, at: resp.at, comment: resp.comment, counted: resp.type === 'revision_requested' ? !uncounted.has(resp.id) : undefined } : null,
        // 수정 요청에 덧붙인 글. 같은 수정 회차로 치고, 제작자가 수정에 착수하면(startedAt) 더 받지 않는다.
        additions: evs.filter(e => e.type === 'revision_added' && e.version === d.version).map(e => ({ id: e.id, at: e.at, comment: e.comment })),
        startedAt: started ? started.at : null
      };
    }).filter(d => d.deliveredAt).sort((a, b) => a.version - b.version);
    const latest = deliveries[deliveries.length - 1] || null;
    // 중간 확인: 정식 납품이 아니다. 검수 기간도 수정 횟수도 시작하지 않고, 의뢰인은 의견만 남긴다.
    const previews = (ep.previews || []).map(p => {
      const posted = evs.find(e => e.type === 'preview_posted' && e.version === p.n);
      return {
        n: p.n, video: p.video, note: p.note || null, subs: p.subs || null, download: !!p.download, subsFile: p.subsFile || null, postedAt: posted ? posted.at : null,
        comments: evs.filter(e => e.type === 'preview_comment' && e.version === p.n).map(e => ({ id: e.id, at: e.at, comment: e.comment }))
      };
    }).filter(p => p.postedAt).sort((a, b) => a.n - b.n);
    const lastPreview = previews[previews.length - 1] || null;
    for (const p of previews) p.open = p === lastPreview && !latest && !(ep.previews.find(x => x.n === p.n) || {}).closed;
    for (const d of deliveries) d.addOpen = d === latest && d.response?.type === 'revision_requested' && !d.startedAt;
    const revisionsUsed = evs.filter(e => e.type === 'revision_requested' && !uncounted.has(e.id)).length;
    let status, approvedAt = null, deemed = false;
    if (!latest) status = lastPreview ? 'preview' : ep.stage === 'production' ? 'production' : 'storyboard';
    else if (latest.response?.type === 'approved') { status = 'approved'; approvedAt = latest.response.at; }
    else if (latest.response?.type === 'revision_requested') status = 'revising';
    else if (nowISO > latest.deadline) { status = 'approved'; approvedAt = latest.deadline; deemed = true; }   // 기간 안에 답이 없으면 승인으로 본다
    else status = 'review';
    return { id: ep.id, label: ep.label, status, approvedAt, deemed, revisionsUsed, freeRevisions, deliveries, previews };
  });
  return { reviewDays, freeRevisions, episodes };
}

// ── 배우 목소리 고르기 ───────────────────────────────────────────────────────
async function listVoiceChoices(env, project) {
  const { results } = await env.DB.prepare('SELECT id, character, choice, comment, at, lang, ip, ua FROM voice_choices WHERE project = ? ORDER BY id').bind(project).all();
  return results;
}
function deriveVoices(data, rows) {
  if (!data.voices?.characters?.length) return null;
  return {
    closed: !!data.voices.closed,
    characters: data.voices.characters.map(c => {
      const hist = rows.filter(r => r.character === c.id);
      const last = hist[hist.length - 1] || null;
      return {
        id: c.id, label: c.label, lang: c.lang || null,
        candidates: c.candidates.map(k => ({ id: k.id, file: k.file, voiceId: k.voiceId || null })),
        choice: last ? { id: last.id, choice: last.choice, comment: last.comment, at: last.at } : null,
        changes: Math.max(0, hist.length - 1)
      };
    })
  };
}

// ── 응답 도우미 ──────────────────────────────────────────────────────────────
function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const h = { Vary: 'Origin' };
  if (allowed.includes(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
    h['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}
const json = (body, status, extra) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', ...extra }
});
class HttpError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }

// ── 인증 ─────────────────────────────────────────────────────────────────────
async function sessionToken(env, project, passHash, exp) {
  return `${exp}.${await hmac(env.SESSION_SECRET, `session:${project}:${exp}:${passHash}`)}`;   // 비밀번호를 바꾸면 예전 토큰은 무효
}
async function requireSession(request, env, projectId) {
  if (!ID_RE.test(projectId || '')) throw new HttpError(401, 'auth');
  const row = await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first();
  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const [exp, sig] = token.split('.');
  if (!row || !exp || !sig || Number(exp) < Date.now()) throw new HttpError(401, 'auth');
  if (Number(exp) > Date.now() + SESSION_DAYS * 86400000) throw new HttpError(401, 'auth');   // 기간을 줄이기 전에 받은 긴 토큰은 받지 않는다
  const good = await sessionToken(env, projectId, row.pass_hash, exp);
  if (!safeEqual(good, token)) throw new HttpError(401, 'auth');
  return row;
}
function requireAdmin(request, env) {
  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!env.ADMIN_TOKEN || !safeEqual(token, env.ADMIN_TOKEN)) throw new HttpError(401, 'auth');
}
async function listEvents(env, project) {
  const { results } = await env.DB.prepare('SELECT id, episode, version, type, comment, at, lang, ip, ua FROM events WHERE project = ? ORDER BY id').bind(project).all();
  return results;
}

// ── 의뢰인 쪽 ────────────────────────────────────────────────────────────────
async function login(request, env) {
  const { project, password } = await request.json().catch(() => ({}));
  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (!ID_RE.test(project || '') || typeof password !== 'string' || !password || password.length > 200) throw new HttpError(401, 'auth');
  const since = new Date(Date.now() - LOGIN_WINDOW_MIN * 60000).toISOString();
  const fails = await env.DB.prepare('SELECT COUNT(*) AS n FROM login_fails WHERE project = ? AND ip = ? AND at > ?').bind(project, ip, since).first();
  if (fails.n >= LOGIN_MAX_FAILS) throw new HttpError(429, 'too_many');
  const row = await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(project).first();
  // 없는 프로젝트도 같은 시간을 들여 계산하고 같은 답을 준다 (주소가 맞는지 알려 주지 않음)
  const hash = await hashPassword(password, row ? row.pass_salt : '00'.repeat(16));
  if (!row || !safeEqual(hash, row.pass_hash)) {
    await env.DB.prepare('INSERT INTO login_fails (project, ip, at) VALUES (?, ?, ?)').bind(project, ip, new Date().toISOString()).run();
    throw new HttpError(401, 'auth');
  }
  const exp = Date.now() + SESSION_DAYS * 86400000;
  return { token: await sessionToken(env, project, row.pass_hash, String(exp)), exp };
}

async function state(request, env, url) {
  const project = url.searchParams.get('project');
  const row = await requireSession(request, env, project);
  const data = JSON.parse(row.data);
  const now = new Date().toISOString();
  const events = await listEvents(env, project);
  const d = derive(data, events, now);
  const exp = Date.now() + VIDEO_URL_HOURS * 3600000;
  for (const ep of d.episodes) for (const del of [...ep.deliveries, ...ep.previews]) {
    const sig = await hmac(env.SESSION_SECRET, `video:${project}/${del.video}:${exp}`);
    del.videoUrl = `${url.origin}/video/${project}/${del.video}?exp=${exp}&sig=${sig}`;
    delete del.video;
    // 내려받기는 그 영상 항목에 "download": true 를 넣었을 때만 연다. 같은 서명 주소에 dl=1을 붙이면 저장용으로 나간다.
    if (del.download) del.downloadUrl = `${del.videoUrl}&dl=1`;
    delete del.download;
    if (del.subsFile) { const o = await env.VIDEOS.get(`${project}/${del.subsFile}`); del.subsFile = o ? await o.text() : null; }
    // 자막은 글자 그대로 함께 보낸다 (작은 글 파일이라 따로 주소를 만들지 않는다. 파일 이름은 보내지 않는다)
    if (del.subs) {
      const out = {};
      for (const l of ['ko', 'fa']) if (del.subs[l]) { const o = await env.VIDEOS.get(`${project}/${del.subs[l]}`); if (o) out[l] = await o.text(); }
      del.subs = Object.keys(out).length ? out : null;
    }
  }
  const voices = deriveVoices(data, await listVoiceChoices(env, project));
  if (voices) for (const c of voices.characters) {
    c.candidates = await Promise.all(c.candidates.map(async k => ({   // 후보 ID(voiceId)와 파일 이름은 의뢰인에게 보내지 않는다
      id: k.id, url: `${url.origin}/audio/${project}/${k.file}?exp=${exp}&sig=${await hmac(env.SESSION_SECRET, `audio:${project}/${k.file}:${exp}`)}`
    })));
  }
  return {
    now, title: data.title, client: data.client, ...d, log: data.log || [], voices,
    events: events.map(e => ({ id: e.id, episode: e.episode, version: e.version, type: e.type, comment: e.comment, at: e.at }))
  };
}

async function respond(request, env) {
  const body = await request.json().catch(() => ({}));
  const row = await requireSession(request, env, body.project);
  const data = JSON.parse(row.data);
  const action = { approve: 'approved', revise: 'revision_requested', add: 'revision_added', comment: 'preview_comment' }[body.action] || null;
  const comment = typeof body.comment === 'string' ? body.comment.trim() : '';
  if (!action) throw new HttpError(400, 'bad_request');
  if (comment.length > MAX_COMMENT) throw new HttpError(400, 'too_long');
  if (action !== 'approved' && !comment) throw new HttpError(400, 'comment_required');
  const now = new Date().toISOString();
  const ep = derive(data, await listEvents(env, body.project), now).episodes.find(e => e.id === body.episode);
  if (!ep) throw new HttpError(404, 'not_found');
  const meta = [body.lang === 'fa' ? 'fa' : 'ko', request.headers.get('CF-Connecting-IP') || '', (request.headers.get('User-Agent') || '').slice(0, 300)];
  if (action === 'preview_comment') {
    const p = ep.previews[ep.previews.length - 1];
    if (!p?.open || p.comments.length >= MAX_PREVIEW_COMMENTS) throw new HttpError(409, 'preview_closed');
    await env.DB.prepare(`INSERT INTO events (project, episode, version, type, comment, at, lang, ip, ua) VALUES (?, ?, ?, 'preview_comment', ?, ?, ?, ?, ?)`)
      .bind(body.project, ep.id, p.n, comment, now, ...meta).run();
    return { ok: true, at: now };
  }
  if (action === 'revision_added') {
    // 덧붙이기: 수정 요청을 보낸 판에만, 제작자가 착수하기 전까지. 착수 기록이 그 사이에 생기면 넣지 않는다.
    const latest = ep.deliveries[ep.deliveries.length - 1];
    if (!latest?.addOpen) throw new HttpError(409, 'add_closed');
    if (latest.additions.length >= MAX_ADDITIONS) throw new HttpError(409, 'add_closed');
    const res = await env.DB.prepare(
      `INSERT INTO events (project, episode, version, type, comment, at, lang, ip, ua)
       SELECT ?1, ?2, ?3, 'revision_added', ?4, ?5, ?6, ?7, ?8
       WHERE NOT EXISTS (SELECT 1 FROM events WHERE project = ?1 AND episode = ?2 AND version = ?3 AND type = 'revision_started')`
    ).bind(body.project, ep.id, latest.version, comment, now, ...meta).run();
    if (!res.meta.changes) throw new HttpError(409, 'add_closed');
    return { ok: true, at: now };
  }
  if (ep.status !== 'review') throw new HttpError(409, 'not_in_review');   // 이미 답했거나, 기간이 지났거나, 납품 전
  const version = ep.deliveries[ep.deliveries.length - 1].version;
  // 같은 판에 답이 이미 있으면 넣지 않는다 (두 번 누르거나 두 기기에서 동시에 눌러도 한 줄만 남는다)
  const res = await env.DB.prepare(
    `INSERT INTO events (project, episode, version, type, comment, at, lang, ip, ua)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
     WHERE NOT EXISTS (SELECT 1 FROM events WHERE project = ?1 AND episode = ?2 AND version = ?3 AND type IN ('approved', 'revision_requested'))`
  ).bind(body.project, ep.id, version, action, comment, now, ...meta).run();
  if (!res.meta.changes) throw new HttpError(409, 'not_in_review');
  return { ok: true, at: now };
}

async function voice(request, env) {
  const body = await request.json().catch(() => ({}));
  const row = await requireSession(request, env, body.project);
  const data = JSON.parse(row.data);
  const c = data.voices?.characters?.find(x => x.id === body.character);
  if (!c) throw new HttpError(404, 'not_found');
  if (data.voices.closed) throw new HttpError(409, 'voice_closed');
  const choice = body.choice === 'none' || c.candidates.some(k => k.id === body.choice) ? body.choice : null;
  const comment = typeof body.comment === 'string' ? body.comment.trim() : '';
  if (!choice) throw new HttpError(400, 'bad_request');
  if (comment.length > MAX_VOICE_COMMENT) throw new HttpError(400, 'too_long');
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM voice_choices WHERE project = ? AND character = ?').bind(body.project, c.id).first();
  if (n.n >= MAX_VOICE_CHANGES) throw new HttpError(409, 'voice_closed');
  const now = new Date().toISOString();
  await env.DB.prepare('INSERT INTO voice_choices (project, character, choice, comment, at, lang, ip, ua) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(body.project, c.id, choice, comment, now, body.lang === 'fa' ? 'fa' : 'ko', request.headers.get('CF-Connecting-IP') || '', (request.headers.get('User-Agent') || '').slice(0, 300)).run();
  return { ok: true, at: now };
}

// 영상(kind 'video', mp4)과 목소리 후보(kind 'audio', mp3)를 서명된 주소로만 내보낸다.
async function media(request, env, url, kind, project, file) {
  const exp = url.searchParams.get('exp') || '', sig = url.searchParams.get('sig') || '';
  if (!ID_RE.test(project) || !(kind === 'video' ? FILE_RE : AUDIO_RE).test(file) || Number(exp) < Date.now()) return new Response('Forbidden', { status: 403 });
  if (!safeEqual(await hmac(env.SESSION_SECRET, `${kind}:${project}/${file}:${exp}`), sig)) return new Response('Forbidden', { status: 403 });
  const key = `${project}/${file}`;
  const head = await env.VIDEOS.head(key);
  if (!head) return new Response('Not found', { status: 404 });
  const size = head.size;
  const headers = { 'Content-Type': kind === 'video' ? 'video/mp4' : 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex', 'Content-Disposition': url.searchParams.get('dl') === '1' ? `attachment; filename="${file}"` : 'inline' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') || '');
  if (m && (m[1] || m[2])) {                        // 휴대폰 브라우저는 영상을 조각(Range)으로 받는다
    let start, end;
    if (m[1]) { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
    else { start = Math.max(0, size - Number(m[2])); end = size - 1; }
    if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    const obj = await env.VIDEOS.get(key, { range: { offset: start, length: end - start + 1 } });
    return new Response(obj.body, { status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) } });
  }
  if (request.method === 'HEAD') return new Response(null, { headers: { ...headers, 'Content-Length': String(size) } });
  const obj = await env.VIDEOS.get(key);
  return new Response(obj.body, { headers: { ...headers, 'Content-Length': String(size) } });
}

// ── 제작자 쪽 (scripts/review.py) ────────────────────────────────────────────
function validateData(data) {
  const errs = [];
  const l10n = v => v && typeof v.ko === 'string' && typeof v.fa === 'string';
  if (!l10n(data.title)) errs.push('title에 ko, fa가 있어야 합니다');
  if (!Array.isArray(data.episodes) || !data.episodes.length) errs.push('episodes가 비어 있습니다');
  const ids = new Set();
  for (const ep of data.episodes || []) {
    if (!/^[a-z0-9]+$/.test(ep.id || '')) errs.push(`화 id는 영문 소문자·숫자만: ${ep.id}`);
    if (ids.has(ep.id)) errs.push(`화 id가 겹칩니다: ${ep.id}`);
    ids.add(ep.id);
    if (!l10n(ep.label)) errs.push(`${ep.id}: label에 ko, fa가 있어야 합니다`);
    if (ep.stage && !['storyboard', 'production'].includes(ep.stage)) errs.push(`${ep.id}: stage는 storyboard 또는 production`);
    const vs = (ep.deliveries || []).map(d => d.version);
    vs.forEach((v, i) => { if (v !== i + 1) errs.push(`${ep.id}: deliveries의 version은 1부터 차례로 (지금 ${vs.join(', ')})`); });
    for (const d of ep.deliveries || []) if (!FILE_RE.test(d.video || '')) errs.push(`${ep.id} v${d.version}: video 파일 이름이 잘못됐습니다 (${d.video})`);
    const ps = (ep.previews || []).map(p => p.n);
    ps.forEach((n, i) => { if (n !== i + 1) errs.push(`${ep.id}: previews의 n은 1부터 차례로 (지금 ${ps.join(', ')})`); });
    for (const p of ep.previews || []) if (!FILE_RE.test(p.video || '')) errs.push(`${ep.id} 중간 확인 ${p.n}: video 파일 이름이 잘못됐습니다 (${p.video})`);
    for (const x of [...(ep.deliveries || []), ...(ep.previews || [])]) for (const [l, f] of Object.entries(x.subs || {}))
      if (!['ko', 'fa'].includes(l) || !SUBS_RE.test(f || '')) errs.push(`${ep.id}: subs는 ko, fa에 .vtt 파일 이름 (${l}: ${f})`);
    for (const x of [...(ep.deliveries || []), ...(ep.previews || [])]) if (x.subsFile != null && !SRT_RE.test(x.subsFile)) errs.push(`${ep.id}: subsFile은 .srt 파일 이름 (${x.subsFile})`);
  }
  if (data.voices) {
    const cids = new Set();
    if (!Array.isArray(data.voices.characters) || !data.voices.characters.length) errs.push('voices.characters가 비어 있습니다');
    for (const c of data.voices.characters || []) {
      if (!/^[a-z0-9]+$/.test(c.id || '')) errs.push(`voices: 인물 id는 영문 소문자·숫자만: ${c.id}`);
      if (cids.has(c.id)) errs.push(`voices: 인물 id가 겹칩니다: ${c.id}`);
      cids.add(c.id);
      if (!l10n(c.label)) errs.push(`voices ${c.id}: label에 ko, fa가 있어야 합니다`);
      if (!Array.isArray(c.candidates) || !c.candidates.length) errs.push(`voices ${c.id}: candidates가 비어 있습니다`);
      const kids = new Set();
      for (const k of c.candidates || []) {
        if (!/^[a-z0-9_]+$/.test(k.id || '') || k.id === 'none') errs.push(`voices ${c.id}: 후보 id가 잘못됐습니다 (${k.id})`);
        if (kids.has(k.id)) errs.push(`voices ${c.id}: 후보 id가 겹칩니다: ${k.id}`);
        kids.add(k.id);
        if (!AUDIO_RE.test(k.file || '')) errs.push(`voices ${c.id}: file 이름이 잘못됐습니다 (${k.file})`);
      }
    }
  }
  return errs;
}

async function putProject(request, env, id) {
  if (!ID_RE.test(id)) throw new HttpError(400, 'bad_id');
  const { data, password } = await request.json();
  const errs = validateData(data || {});
  if (errs.length) return json({ error: 'invalid', details: errs }, 400);
  const old = await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(id).first();
  if (!old && !password) return json({ error: 'invalid', details: ['처음 올릴 때는 password가 필요합니다'] }, 400);
  if (password != null && String(password).length < 8) return json({ error: 'invalid', details: ['password는 8자 이상'] }, 400);
  const now = new Date().toISOString();
  const events = old ? await listEvents(env, id) : [];
  // 새로 올라온 납품을 찾는다. 앞선 판에 수정 요청이 있어야 다음 판을 낼 수 있고, 영상이 실제로 올라와 있어야 한다.
  const fresh = [];
  for (const ep of data.episodes) for (const d of ep.deliveries || []) {
    const has = events.some(e => e.episode === ep.id && e.version === d.version && e.type === 'delivered');
    if (has) continue;
    if (!(await env.VIDEOS.head(`${id}/${d.video}`))) return json({ error: 'invalid', details: [`${ep.id} v${d.version}: 영상 ${d.video}가 아직 올라가지 않았습니다. 먼저 video 명령으로 올리세요`] }, 400);
    if (d.version > 1 && !events.some(e => e.episode === ep.id && e.version === d.version - 1 && e.type === 'revision_requested'))
      return json({ error: 'invalid', details: [`${ep.id} v${d.version}: v${d.version - 1}에 수정 요청이 없어 새 판을 낼 수 없습니다`] }, 400);
    fresh.push({ episode: ep.id, version: d.version });
  }
  // 새로 올라온 중간 확인 영상. 납품이 아니므로 검수 기간을 시작하지 않는다.
  const previewed = [];
  for (const ep of data.episodes) for (const p of ep.previews || []) {
    if (events.some(e => e.episode === ep.id && e.version === p.n && e.type === 'preview_posted')) continue;
    if (!(await env.VIDEOS.head(`${id}/${p.video}`))) return json({ error: 'invalid', details: [`${ep.id} 중간 확인 ${p.n}: 영상 ${p.video}가 아직 올라가지 않았습니다. 먼저 video 명령으로 올리세요`] }, 400);
    previewed.push({ episode: ep.id, n: p.n });
  }
  for (const ep of data.episodes) for (const x of [...(ep.deliveries || []), ...(ep.previews || [])]) for (const f of Object.values(x.subs || {}))
    if (!(await env.VIDEOS.head(`${id}/${f}`))) return json({ error: 'invalid', details: [`${ep.id}: 자막 ${f}가 아직 올라가지 않았습니다. 먼저 subs 명령으로 올리세요`] }, 400);
  for (const ep of data.episodes) for (const x of [...(ep.deliveries || []), ...(ep.previews || [])])
    if (x.subsFile && !(await env.VIDEOS.head(`${id}/${x.subsFile}`))) return json({ error: 'invalid', details: [`${ep.id}: 자막 ${x.subsFile}가 아직 올라가지 않았습니다. 먼저 subs 명령으로 올리세요`] }, 400);
  for (const c of data.voices?.characters || []) for (const k of c.candidates)
    if (!(await env.VIDEOS.head(`${id}/${k.file}`))) return json({ error: 'invalid', details: [`voices ${c.id}: 음성 ${k.file}가 아직 올라가지 않았습니다. 먼저 audio 명령으로 올리세요`] }, 400);
  // 수정 착수 표시(revisionStarted)를 처음 본 판은 그 시각을 기록한다. 이때부터 의뢰인은 그 수정 요청에 덧붙일 수 없다.
  const started = [];
  for (const ep of data.episodes) for (const d of ep.deliveries || []) {
    if (!d.revisionStarted || events.some(e => e.episode === ep.id && e.version === d.version && e.type === 'revision_started')) continue;
    if (!events.some(e => e.episode === ep.id && e.version === d.version && e.type === 'revision_requested'))
      return json({ error: 'invalid', details: [`${ep.id} v${d.version}: 수정 요청이 없어 revisionStarted를 켤 수 없습니다`] }, 400);
    started.push({ episode: ep.id, version: d.version });
  }
  // 비밀번호가 그대로면 건드리지 않는다 (바뀌면 의뢰인이 다시 로그인해야 하므로, 데이터 파일에 남겨 둔 채 여러 번 반영해도 괜찮게)
  let salt = old?.pass_salt, hash = old?.pass_hash, passwordChanged = false;
  if (password != null && !(old && safeEqual(await hashPassword(String(password), old.pass_salt), old.pass_hash))) {
    salt = hex(crypto.getRandomValues(new Uint8Array(16))); hash = await hashPassword(String(password), salt); passwordChanged = true;
  }
  const stmts = [
    env.DB.prepare(`INSERT INTO projects (id, data, pass_salt, pass_hash, updated_at) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT (id) DO UPDATE SET data = excluded.data, pass_salt = excluded.pass_salt, pass_hash = excluded.pass_hash, updated_at = excluded.updated_at`)
      .bind(id, JSON.stringify(data), salt, hash, now),
    ...fresh.map(f => env.DB.prepare(`INSERT INTO events (project, episode, version, type, at) VALUES (?, ?, ?, 'delivered', ?)`).bind(id, f.episode, f.version, now)),
    ...previewed.map(f => env.DB.prepare(`INSERT INTO events (project, episode, version, type, at) VALUES (?, ?, ?, 'preview_posted', ?)`).bind(id, f.episode, f.n, now)),
    ...started.map(f => env.DB.prepare(`INSERT INTO events (project, episode, version, type, at) VALUES (?, ?, ?, 'revision_started', ?)`).bind(id, f.episode, f.version, now))
  ];
  await env.DB.batch(stmts);
  return json({ ok: true, at: now, delivered: fresh, previewed, started, passwordChanged }, 200);
}

async function exportProject(env, id) {
  const row = await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'not_found');
  const data = JSON.parse(row.data), now = new Date().toISOString(), events = await listEvents(env, id);
  const voiceChoices = await listVoiceChoices(env, id);
  return { project: id, exportedAt: now, title: data.title, client: data.client, ...derive(data, events, now), events, voices: deriveVoices(data, voiceChoices), voiceChoices };
}

// ── 라우터 ───────────────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    const parts = url.pathname.split('/').filter(Boolean);
    try {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) throw new HttpError(500, 'not_configured');
      if ((parts[0] === 'video' || parts[0] === 'audio') && parts.length === 3 && (request.method === 'GET' || request.method === 'HEAD')) return await media(request, env, url, parts[0], parts[1], parts[2]);
      await ensureSchema(env);
      if (url.pathname === '/login' && request.method === 'POST') return json(await login(request, env), 200, cors);
      if (url.pathname === '/state' && request.method === 'GET') return json(await state(request, env, url), 200, cors);
      if (url.pathname === '/respond' && request.method === 'POST') return json(await respond(request, env), 200, cors);
      if (url.pathname === '/voice' && request.method === 'POST') return json(await voice(request, env), 200, cors);
      if (parts[0] === 'admin') {
        requireAdmin(request, env);
        if (parts[1] === 'project' && parts.length === 3 && request.method === 'PUT') return await putProject(request, env, parts[2]);
        if (parts[1] === 'export' && parts.length === 3 && request.method === 'GET') return json(await exportProject(env, parts[2]), 200);
        if (parts[1] === 'video' && parts.length === 4 && request.method === 'PUT') {
          if (!ID_RE.test(parts[2]) || !FILE_RE.test(parts[3])) throw new HttpError(400, 'bad_name');
          if (await env.VIDEOS.head(`${parts[2]}/${parts[3]}`)) throw new HttpError(409, 'exists');   // 납품한 영상은 덮어쓰지 않는다. 고친 영상은 다음 판(v2)으로
          const obj = await env.VIDEOS.put(`${parts[2]}/${parts[3]}`, request.body, { httpMetadata: { contentType: 'video/mp4' } });
          return json({ ok: true, size: obj.size }, 200);
        }
        if (parts[1] === 'subs' && parts.length === 4 && request.method === 'PUT') {
          const srt = SRT_RE.test(parts[3]);   // .srt는 의뢰인이 내려받는 파일(subsFile), .vtt는 재생기에 붙는 자막(subs)
          if (!ID_RE.test(parts[2]) || !(srt || SUBS_RE.test(parts[3]))) throw new HttpError(400, 'bad_name');
          const text = await request.text();   // 자막은 오타를 고칠 수 있게 덮어쓰기를 허용한다
          if (!(srt ? text.includes('-->') : text.startsWith('WEBVTT')) || text.length > MAX_SUBS_BYTES) throw new HttpError(400, 'bad_subs');
          await env.VIDEOS.put(`${parts[2]}/${parts[3]}`, text, { httpMetadata: { contentType: srt ? 'application/x-subrip; charset=utf-8' : 'text/vtt; charset=utf-8' } });
          return json({ ok: true, size: text.length }, 200);
        }
        if (parts[1] === 'audio' && parts.length === 4 && request.method === 'PUT') {
          if (!ID_RE.test(parts[2]) || !AUDIO_RE.test(parts[3])) throw new HttpError(400, 'bad_name');
          if (await env.VIDEOS.head(`${parts[2]}/${parts[3]}`)) throw new HttpError(409, 'exists');   // 의뢰인이 들은 후보가 나중에 다른 소리로 바뀌지 않게 덮어쓰지 않는다
          const obj = await env.VIDEOS.put(`${parts[2]}/${parts[3]}`, request.body, { httpMetadata: { contentType: 'audio/mpeg' } });
          return json({ ok: true, size: obj.size }, 200);
        }
      }
      throw new HttpError(404, 'not_found');
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code }, e.status, cors);
      console.error(e);
      return json({ error: 'server' }, 500, cors);
    }
  }
};
