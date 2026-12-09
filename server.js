/**
 * 들락날락 키오스크 서버 v3.2
 * 광양시청소년문화센터
 * Node.js + Express + Supabase + SSE
 *
 * v3.2 변경사항 (이용기록부 전체 날짜 조회)
 * - /api/records 엔드포인트 추가: ?date=전체 또는 ?date=2026. 5. 13.
 * - getState()는 SSE/실시간용으로 오늘 날짜만 유지 (트래픽 절감 유지)
 * - admin.html의 이용기록부 탭에서 날짜 선택 시 /api/records 호출
 */

const crypto = require('crypto');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const app = express();
const PORT = process.env.PORT || 3000;

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
);

app.set('trust proxy', 1);
app.use(express.json());
// 화면 파일(*.html)만 공개한다. 폴더 전체를 공개하면 server.js 같은 소스까지 내려받을 수 있다.
app.get(/^\/([a-z]+\.html)$/, (req, res) => {
  res.sendFile(req.params[0], { root: __dirname }, err => { if (err && !res.headersSent) res.sendStatus(404); });
});
// 선생님 승인 화면을 휴대폰 앱처럼 쓰는 데 필요한 파일
for (const file of ['approve-sw.js', 'approve.webmanifest', 'approve-icon.png']) {
  app.get('/' + file, (req, res) => res.sendFile(file, { root: __dirname }, err => { if (err && !res.headersSent) res.sendStatus(404); }));
}
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, x-admin-token');
  res.header('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

let pcTimers = {};
let sseClients = [];

// ===================== 관리자 인증 =====================
// ⚠️ 배포 환경(Railway 등)에 ADMIN_PW 환경변수를 반드시 설정하세요.
// 기본 비밀번호는 없습니다. 설정하지 않으면 키오스크는 동작하지만 관리자 로그인이 막힙니다.
const ADMIN_PW = process.env.ADMIN_PW || '';
if (!ADMIN_PW) {
  console.warn('[경고] ADMIN_PW 환경변수가 설정되지 않아 관리자 로그인을 사용할 수 없습니다.');
}

// 실패 횟수 제한: 같은 대상에 대해 10분 동안 max회 틀리면 잠근다
const FAIL_WINDOW_MS = 10 * 60000;
const failures = new Map();
function isLocked(key, max) {
  const f = failures.get(key);
  return !!f && Date.now() - f.start <= FAIL_WINDOW_MS && f.count >= max;
}
function noteFailure(key) {
  const f = failures.get(key);
  if (!f || Date.now() - f.start > FAIL_WINDOW_MS) failures.set(key, { start: Date.now(), count: 1 });
  else f.count++;
}
setInterval(() => {
  for (const [key, f] of failures) if (Date.now() - f.start > FAIL_WINDOW_MS) failures.delete(key);
}, FAIL_WINDOW_MS);

// 비밀번호는 로그인할 때만 확인하고, 이후 요청은 12시간짜리 서명 토큰으로 인증한다.
// (로그인이 잠겨도 이미 로그인한 관리자는 계속 사용할 수 있다)
const ADMIN_TOKEN_MS = 12 * 60 * 60000;
function safeEqual(a, b) {
  const h = v => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}
function signToken(exp) {
  return crypto.createHmac('sha256', ADMIN_PW).update('admin:' + exp).digest('hex');
}
function isValidToken(token) {
  if (!ADMIN_PW) return false;
  const [exp, sig] = String(token).split('.');
  return Number(exp) > Date.now() && safeEqual(sig, signToken(exp));
}
app.use((req, res, next) => {
  const token = req.headers['x-admin-token'];
  if (token && !isValidToken(token)) return res.status(401).json({ error: '관리자 로그인이 만료되었습니다' });
  req.isAdmin = !!token;
  next();
});
function requireAdmin(req, res, next) {
  if (!req.isAdmin) return res.status(401).json({ error: '관리자 인증 필요' });
  next();
}
app.post('/api/admin/verify', (req, res) => {
  if (!ADMIN_PW) return res.status(503).json({ ok: false, error: '서버에 관리자 비밀번호(ADMIN_PW)가 설정되지 않았습니다' });
  const key = 'login:' + req.ip;
  if (isLocked(key, 10)) return res.status(429).json({ ok: false, error: '여러 번 틀려 잠겼습니다. 10분 후 다시 시도해주세요' });
  const { pw } = req.body || {};
  if (typeof pw !== 'string' || !safeEqual(pw, ADMIN_PW)) {
    noteFailure(key);
    return res.json({ ok: false });
  }
  failures.delete(key);
  const exp = Date.now() + ADMIN_TOKEN_MS;
  res.json({ ok: true, token: exp + '.' + signToken(exp) });
});

// ===================== 본인 확인 (반납/대기 취소) =====================
// 관리자이거나, 등록한 연락처 뒤 4자리를 아는 사람만 통과. 통과하지 못하면 응답까지 보내고 false를 돌려준다.
function checkOwner(req, res, key, phone) {
  if (req.isAdmin) return true;
  if (isLocked(key, 5)) {
    res.status(429).json({ error: '여러 번 틀려 잠겼습니다. 직원에게 문의해주세요' });
    return false;
  }
  const code = String((req.body || {}).last4 || '');
  const digits = String(phone || '').replace(/\D/g, '');
  if (/^\d{4}$/.test(code) && digits.length >= 4 && digits.endsWith(code)) {
    failures.delete(key);
    return true;
  }
  noteFailure(key);
  res.status(403).json({ error: '연락처 뒤 4자리가 일치하지 않습니다' });
  return false;
}

// ===================== 입력 정제 (XSS/데이터 오염 방지) =====================
function sanitizeText(v, maxLen = 60) {
  if (v == null) return v;
  if (typeof v !== 'string') return ''; // 배열/객체로 보내 정제를 우회하는 것 방지
  return v.replace(/[<>&"']/g, '').trim().slice(0, maxLen);
}

// ===================== 간단한 요청 빈도 제한 =====================
function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return xff.split(',')[0].trim();
  return req.socket.remoteAddress;
}
const rateBuckets = new Map();
function rateLimit({ windowMs = 60000, max = 20 } = {}) {
  return (req, res, next) => {
    const key = getClientIp(req);
    const now = Date.now();
    let bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.start > windowMs) {
      bucket = { start: now, count: 0 };
      rateBuckets.set(key, bucket);
    }
    bucket.count++;
    if (bucket.count > max) {
      return res.status(429).json({ error: '요청이 너무 많습니다. 잠시 후 다시 시도해주세요.' });
    }
    next();
  };
}
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) {
    if (now - bucket.start > 5 * 60000) rateBuckets.delete(key);
  }
}, 5 * 60000);

// ===================== getState 캐시 =====================
let stateCache = null;
let stateCacheTime = 0;
const STATE_CACHE_TTL = 5000; // 5초

async function getState(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && stateCache && (now - stateCacheTime) < STATE_CACHE_TTL) {
    return stateCache;
  }

  // SSE/실시간용: 오늘 날짜만 조회 (트래픽 절감 유지)
  const today = todayStr();

  const [recRes, pcRes, pcQRes, kqRes, pqRes, notRes, fsRes] = await Promise.all([
    supabase.from('records').select('*').eq('date', today).order('id', { ascending: true }),
    supabase.from('pc_status').select('*').order('pc_key'),
    supabase.from('pc_queue').select('*').order('id', { ascending: true }),
    supabase.from('karaoke_queue').select('*').order('id', { ascending: true }),
    supabase.from('pool_queue').select('*').order('id', { ascending: true }),
    supabase.from('notices').select('*').eq('active', true).order('id', { ascending: false }),
    supabase.from('facility_status').select('*'),
  ]);

  const records = (recRes.data || []).map(r => ({
    id: r.id, date: r.date, time: r.time,
    name: r.name, phone: r.phone, facility: r.facility,
    booth: r.booth, game: r.game || '-', active: r.active, endTime: r.end_time,
    grade: r.grade || '-', gender: r.gender || '-', headcount: r.headcount || 1, endMs: recordEndMs(r),
  }));

  const pcStatus = {};
  (pcRes.data || []).forEach(p => {
    pcStatus[p.pc_key] = { free: p.free, user: p.user_name, phone: p.phone, time: p.start_time, endTime: p.end_time, endMs: p.end_ms };
  });

  const pcQueue = (pcQRes.data || []).map(q => ({ id: q.id, name: q.name, phone: q.phone, time: q.time, grade: q.grade || '-' }));
  const karaokeQueue = (kqRes.data || []).map(q => ({ id: q.id, name: q.name, phone: q.phone, time: q.time, grade: q.grade || '-' }));
  const poolQueue = (pqRes.data || []).map(q => ({ id: q.id, name: q.name, phone: q.phone, time: q.time, grade: q.grade || '-' }));
  const notices = (notRes.data || []).map(n => ({ id: n.id, title: n.title, content: n.content, createdAt: n.created_at }));

  const facilityStatus = {};
  (fsRes.data || []).forEach(f => { facilityStatus[f.id] = { inspection: f.inspection, msg: f.inspection_msg }; });

  const result = { records, pcStatus, pcQueue, karaokeQueue, poolQueue, notices, facilityStatus, pcPowerStatus, karaokeRequests };

  stateCache = result;
  stateCacheTime = now;

  return result;
}

// 로그인하지 않은 화면(키오스크/반납)에 내보내는 상태: 이용 중인 기록만, 이름은 가리고 연락처·학년·성별은 제외
function maskName(name) {
  const c = Array.from(name || '');
  if (c.length <= 1) return c.join('');
  if (c.length === 2) return c[0] + '*';
  return c[0] + '*'.repeat(c.length - 2) + c[c.length - 1];
}
function publicRequest(r) {
  return { id: r.id, booth: r.booth, name: maskName(r.name), headcount: r.headcount, time: r.time, status: r.status === 'processing' ? 'pending' : r.status, reason: r.reason, mics: KARAOKE_MICS[r.booth] || '' };
}
function publicState(state) {
  state = withCalls(state);
  const queue = q => q.map(x => ({ id: x.id, name: maskName(x.name), time: x.time, calledUntil: x.calledUntil }));
  const pcStatus = {};
  Object.entries(state.pcStatus).forEach(([k, s]) => {
    pcStatus[k] = { free: s.free, user: maskName(s.user), time: s.time, endTime: s.endTime, endMs: s.endMs };
  });
  return {
    records: state.records.filter(r => r.active).map(r => ({
      id: r.id, date: r.date, time: r.time, name: maskName(r.name),
      facility: r.facility, booth: r.booth, active: r.active, headcount: r.headcount, endMs: r.endMs,
    })),
    pcStatus,
    pcQueue: queue(state.pcQueue), karaokeQueue: queue(state.karaokeQueue), poolQueue: queue(state.poolQueue),
    notices: state.notices, facilityStatus: state.facilityStatus, pcPowerStatus: state.pcPowerStatus,
    karaokeRequests: state.karaokeRequests.map(publicRequest),
  };
}

function invalidateCache() {
  stateCache = null;
  stateCacheTime = 0;
}

function formatPhone(phone) {
  const v = (phone || '').replace(/\D/g, '');
  if (v.length > 10) return `${v.slice(0,3)}-${v.slice(3,7)}-${v.slice(7,11)}`;
  if (v.length > 7) return `${v.slice(0,3)}-${v.slice(3,6)}-${v.slice(6,10)}`;
  if (v.length > 3) return `${v.slice(0,3)}-${v.slice(3)}`;
  return phone;
}

// ===================== 중복 등록 방지 / PC 일일 이용 제한 =====================
// 오늘 기록만 본다. 지난 날짜에 반납하지 않은 기록 때문에 등록이 막히면 안 된다.
async function hasActiveUsage(phone) {
  const { data } = await supabase.from('records').select('id').eq('phone', phone).eq('date', todayStr()).eq('active', true).limit(1);
  return !!(data && data.length);
}
const PC_DAILY_LIMIT = 3;
async function pcUsesToday(phone) {
  const { data } = await supabase.from('records').select('id').eq('facility', 'PC').eq('phone', phone).eq('date', todayStr());
  return (data || []).length;
}

const KR_TZ = 'Asia/Seoul';
function nowStr() {
  return new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: KR_TZ, hour12: false });
}
function todayStr() {
  return new Date().toLocaleDateString('ko-KR', { timeZone: KR_TZ });
}

// ===================== SSE =====================
// /events는 로그인 없이 연결되므로 이름이 들어간 알림 문구는 내보내지 않는다
function broadcast(eventName, data) {
  if (eventName === 'notify') data = { type: data.type, pcKey: data.pcKey, auto: data.auto };
  const msg = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  sseClients = sseClients.filter(c => { try { c.write(msg); return true; } catch(e) { return false; } });
}

app.get('/events', async (req, res) => {
  const clientIp = getClientIp(req);

  const sameIpCount = sseClients.filter(c => c._clientIp === clientIp).length;
  if (sameIpCount >= 3) {
    console.warn(`[SSE 제한] ${clientIp} 연결 초과 (${sameIpCount}개) — 거부`);
    return res.status(429).end();
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.flushHeaders();

  res._clientIp = clientIp;

  try {
    const state = publicState(await getState());
    res.write(`event: init\ndata: ${JSON.stringify(state)}\n\n`);
  } catch(e) { console.error('SSE init error:', e); }

  sseClients.push(res);
  console.log(`[SSE] 연결 (+1) 현재 ${sseClients.length}개 — ${clientIp}`);

  const hb = setInterval(() => { try { res.write(': heartbeat\n\n'); } catch(e) {} }, 20000);
  req.on('close', () => {
    clearInterval(hb);
    sseClients = sseClients.filter(c => c !== res);
    console.log(`[SSE] 연결 해제 (-1) 현재 ${sseClients.length}개 — ${clientIp}`);
  });
});

// ===================== 상태 조회 헬퍼 =====================
async function refreshAndBroadcast(eventName, extraData) {
  invalidateCache();
  const state = await getState(true);
  broadcast('update', publicState(state));
  if (eventName && extraData) {
    broadcast(eventName, extraData);
  }
  return state;
}

// ===================== API: 상태 (실시간/오늘) =====================
app.get('/api/state', async (req, res) => {
  res.header('Cache-Control', 'no-store');
  try {
    const state = await getState();
    sweepRequests();
    res.json(req.isAdmin ? withCalls(state) : publicState(state));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ===================== Supabase 페이지 조회 =====================
// Supabase(PostgREST)는 요청 1회당 최대 1000행만 반환하므로 range로 나눠 끝까지 가져온다.
// buildQuery는 매번 새 쿼리를 만들어야 하며, 고유 컬럼(id)으로 정렬되어 있어야 페이지가 겹치지 않는다.
const PAGE_SIZE = 1000;
async function fetchAllRows(buildQuery, max = Infinity) {
  const rows = [];
  while (rows.length < max) {
    const from = rows.length;
    const to = Math.min(from + PAGE_SIZE, max) - 1;
    const { data, error } = await buildQuery().range(from, to);
    if (error) return { data: null, error };
    rows.push(...(data || []));
    if (!data || data.length < to - from + 1) break;
  }
  return { data: rows, error: null };
}

// ===================== API: 이용기록 날짜 목록 (관리자 전용: 개인정보 포함) =====================
app.get('/api/records/dates', requireAdmin, async (req, res) => {
  try {
    // date는 "2026. 9. 30." 형식의 문자열이라 date로 정렬하면 "2026. 9." 가 "2026. 10." 보다 앞에 옴.
    // Supabase는 한 번에 최대 1000행만 반환하므로, id 순으로 끝까지 페이지 조회해야 최근 달이 누락되지 않음.
    const { data, error } = await fetchAllRows(() =>
      supabase.from('records').select('date').order('id', { ascending: false })
    );
    if (error) return res.status(500).json({ error: error.message });
    const dates = [...new Set((data || []).map(r => r.date))];
    res.json({ dates });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ===================== API: 이용기록 조회 (날짜 필터 지원) =====================
// ?date=전체  → 전체 기간
// ?date=2026. 5. 13.  → 특정 날짜
// (파라미터 없음)  → 오늘
// 관리자 전용: 이름/전화번호 등 개인정보가 포함되므로 인증 필요
app.get('/api/records', requireAdmin, async (req, res) => {
  try {
    const { date } = req.query;
    const buildQuery = () => {
      let query = supabase.from('records').select('*').order('id', { ascending: false });

      if (!date || date === '오늘') {
        // 오늘만
        query = query.eq('date', todayStr());
      } else if (date.startsWith('월:')) {
        // 월별 필터: "월:2026년 6월" → "2026. 6." 포함하는 날짜
        const m = date.match(/(\d+)년\s*(\d+)월/);
        if (m) {
          const prefix = `${m[1]}. ${parseInt(m[2])}.`; // "2026. 6."
          query = query.like('date', `${prefix}%`);
        }
      } else if (date !== '전체') {
        // 특정 날짜
        query = query.eq('date', date);
      }
      // date === '전체' 이면 필터 없이 전체 조회
      return query;
    };

    // .limit(10000)만으로는 Supabase 1000행 제한에 걸리므로 페이지 단위로 최대 10000건 조회
    const { data, error } = await fetchAllRows(buildQuery, 10000);
    if (error) return res.status(500).json({ error: error.message });

    const records = (data || []).map(r => ({
      id: r.id, date: r.date, time: r.time,
      name: r.name, phone: r.phone, facility: r.facility,
      booth: r.booth, game: r.game || '-', active: r.active, endTime: r.end_time,
      grade: r.grade || '-', gender: r.gender || '-', headcount: r.headcount || 1,
    }));

    res.json({ records });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ===================== PC 타이머 =====================
async function restoreTimers() {
  const { data } = await supabase.from('pc_status').select('*').eq('free', false);
  if (!data) return;
  data.forEach(p => {
    if (p.end_ms) {
      const rem = p.end_ms - Date.now();
      if (rem > 0) pcTimers[p.pc_key] = setTimeout(() => endPC(p.pc_key, true), rem);
      else endPC(p.pc_key, true);
    }
  });
}

async function endPC(pcKey, auto = false) {
  if (pcTimers[pcKey]) { clearTimeout(pcTimers[pcKey]); delete pcTimers[pcKey]; }
  const { data: pcData } = await supabase.from('pc_status').select('user_name').eq('pc_key', pcKey).single();
  const prevUser = pcData?.user_name || '';
  await Promise.all([
    supabase.from('pc_status').update({ free: true, user_name: null, phone: null, start_time: null, end_time: null, end_ms: null }).eq('pc_key', pcKey),
    supabase.from('records').update({ active: false, end_time: nowStr() }).eq('facility', 'PC').eq('booth', pcKey).eq('active', true),
  ]);
  setPCCommand(pcKey, 'shutdown');
  console.log(`[자동 종료] ${pcKey} 끄기 명령 자동 전송`);

  const state = await refreshAndBroadcast('notify', {
    type: 'pc_end',
    message: `${pcKey} 이용 종료${auto ? ' (1시간 만료)' : ''} — ${prevUser} 🔴 자동 끄기 명령 전송`,
    pcKey, auto
  });

  if (state.pcQueue.length > 0) {
    broadcast('notify', { type: 'queue_ready', message: `⏳ ${pcKey} 빈자리! 대기자 ${state.pcQueue[0].name}님 배정 가능`, next: state.pcQueue[0], pcKey });
  }
}

// ===================== API: 일반 시설 등록 =====================
app.post('/api/register', rateLimit(), async (req, res) => {
  let { name, phone, facility, booth, game, grade, gender, headcount } = req.body;
  if (!name || !phone || !facility) return res.status(400).json({ error: '필수 항목 누락' });
  name = sanitizeText(name, 30);
  phone = formatPhone(sanitizeText(phone, 20));
  facility = sanitizeText(facility, 20);
  booth = sanitizeText(booth, 20);
  game = sanitizeText(game, 30);
  grade = sanitizeText(grade, 20);
  gender = sanitizeText(gender, 20);
  if (!name || !phone) return res.status(400).json({ error: '필수 항목 누락' });
  if (facility === KARAOKE && !req.isAdmin) return res.status(403).json({ error: '노래방은 선생님 승인이 필요합니다. 화면을 새로고침한 뒤 다시 신청해주세요' });
  if (await hasActiveUsage(phone)) return res.status(409).json({ error: '이미 다른 시설을 이용 중입니다' });
  const missed = await checkMissed(req, res, phone);
  if (missed === null) return;
  if (facility === '포켓볼' && await heldForQueue(req, 'pool_queue')) return res.status(409).json({ error: '대기하던 사람이 먼저예요. 대기를 걸어 주세요' });
  const { data, error } = await supabase.from('records').insert({
    date: todayStr(), time: nowStr(), name, phone, facility, booth: booth || '-',
    game: game || '-', active: true, grade: grade || '-', gender: gender || '-',
    headcount: headcount || 1,
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  await refreshAndBroadcast('notify', { type: 'register', message: `${facility} 등록 — ${name} ${gender||''} ${grade||''} ${headcount>1?headcount+'명':''} (${booth || '자유이용'})` });
  res.json({ ok: true, record: data, missed });
});

// ===================== API: PC 시작 =====================
app.post('/api/pc/start', rateLimit(), async (req, res) => {
  let { name, phone, pcKey, grade, gender } = req.body;
  if (!name || !phone || !pcKey) return res.status(400).json({ error: '필수 항목 누락' });
  name = sanitizeText(name, 30);
  phone = formatPhone(sanitizeText(phone, 20));
  grade = sanitizeText(grade, 20);
  gender = sanitizeText(gender, 20);
  if (!name || !phone) return res.status(400).json({ error: '필수 항목 누락' });
  // 관리자가 연락처 없이 시작하면 모두 '-'로 저장되어 서로 같은 사람으로 보이므로 중복/횟수 확인을 건너뛴다
  if (!(req.isAdmin && !/\d/.test(phone))) {
    if (await hasActiveUsage(phone)) return res.status(409).json({ error: '이미 다른 시설을 이용 중입니다' });
    if ((await pcUsesToday(phone)) >= PC_DAILY_LIMIT) return res.status(403).json({ error: `오늘 PC 이용 횟수(${PC_DAILY_LIMIT}회)를 모두 사용하셨습니다` });
  }
  const missed = await checkMissed(req, res, phone);
  if (missed === null) return;
  if (await heldForQueue(req, 'pc_queue')) return res.status(409).json({ error: '대기하던 사람이 먼저예요. 대기를 걸어 주세요' });
  const t = nowStr(); const endMs = Date.now() + 60 * 60 * 1000;
  const endTimeStr = new Date(endMs).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', timeZone: KR_TZ, hour12: false });
  // free===true 조건을 걸어 원자적으로 선점 (동시 요청 시 중복 배정 방지)
  const { data: claimed, error: claimErr } = await supabase.from('pc_status')
    .update({ free: false, user_name: name, phone, start_time: t, end_time: endTimeStr, end_ms: endMs })
    .eq('pc_key', pcKey).eq('free', true).select();
  if (claimErr) return res.status(500).json({ error: claimErr.message });
  if (!claimed || claimed.length === 0) return res.status(409).json({ error: '이미 사용 중' });
  await supabase.from('records').insert({ date: todayStr(), time: t, name, phone, facility: 'PC', booth: pcKey, game: '-', active: true, grade: grade || '-', gender: gender || '-' });
  if (pcTimers[pcKey]) clearTimeout(pcTimers[pcKey]);
  pcTimers[pcKey] = setTimeout(() => endPC(pcKey, true), 60 * 60 * 1000);
  setPCCommand(pcKey, 'wakeup');
  console.log(`[자동 WOL] ${pcKey} 켜기 명령 전송`);
  await refreshAndBroadcast('notify', { type: 'pc_start', message: `${pcKey} 이용 시작 — ${name} ${gender||''} ${grade||''} (종료: ${endTimeStr}) 💡 자동 켜기 명령 전송`, pcKey });
  res.json({ ok: true, endTime: endTimeStr, missed });
});

// ===================== API: PC 종료 =====================
app.post('/api/pc/end', async (req, res) => {
  const { pcKey } = req.body;
  if (!PC_CONFIG[pcKey]) return res.status(400).json({ error: '잘못된 PC' });
  if (!req.isAdmin) {
    const { data } = await supabase.from('pc_status').select('free, phone').eq('pc_key', pcKey).limit(1);
    const pc = data && data[0];
    if (!pc || pc.free) return res.status(409).json({ error: '이용 중인 PC가 아닙니다' });
    if (!checkOwner(req, res, 'pc:' + pcKey, pc.phone)) return;
  }
  await endPC(pcKey, false);
  res.json({ ok: true });
});

// ===================== API: PC 대기 =====================
app.post('/api/pc/queue', rateLimit(), async (req, res) => {
  let { name, phone, grade } = req.body;
  if (!name || !phone) return res.status(400).json({ error: '필수 항목 누락' });
  name = sanitizeText(name, 30); phone = formatPhone(sanitizeText(phone, 20)); grade = sanitizeText(grade, 20);
  if (!name || !phone) return res.status(400).json({ error: '필수 항목 누락' });
  if (await hasActiveUsage(phone)) return res.status(409).json({ error: '이미 다른 시설을 이용 중입니다' });
  if ((await pcUsesToday(phone)) >= PC_DAILY_LIMIT) return res.status(403).json({ error: `오늘 PC 이용 횟수(${PC_DAILY_LIMIT}회)를 모두 사용하셨습니다` });
  if (await inAnyQueue(phone)) return res.status(409).json({ error: '이미 대기 중입니다. 대기는 한 곳만 걸 수 있어요' });
  if ((await checkMissed(req, res, phone)) === null) return;
  await supabase.from('pc_queue').insert({ name, phone, time: nowStr(), grade: grade || '-' });
  const state = await refreshAndBroadcast('notify', { type: 'queue', message: `PC 대기 등록 — ${name} ${grade||''}` });
  res.json({ ok: true, position: state.pcQueue.length });
});

// ===================== API: PC 대기 취소 =====================
async function cancelQueue(table, req, res) {
  const id = Number(req.body.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'id 필요' });
  const { data } = await supabase.from(table).select('id, phone').eq('id', id).limit(1);
  if (!data || !data.length) return res.status(404).json({ error: '이미 취소되었거나 배정된 대기입니다' });
  if (!checkOwner(req, res, table + ':' + id, data[0].phone)) return;
  await supabase.from(table).delete().eq('id', id);
  await refreshAndBroadcast();
  res.json({ ok: true });
}
app.post('/api/pc/queue-cancel', (req, res) => cancelQueue('pc_queue', req, res));

// ===================== API: PC 대기 → 빈자리 자동배정 =====================
app.post('/api/pc/queue-assign', async (req, res) => {
  const { pcKey } = req.body;
  if (!pcKey) return res.status(400).json({ error: 'pcKey 필요' });
  const { data: queue } = await supabase.from('pc_queue').select('*').order('id');
  if (!queue?.length) return res.status(400).json({ error: '대기자 없음' });

  // 대기는 자동으로 취소하지 않는다. 지금 배정할 수 없는 대기자(다른 시설 이용 중 / 오늘 PC 횟수 소진)는
  // 대기열에 그대로 두고 건너뛰며, 배정 가능한 첫 번째 대기자에게 배정한다.
  const skipped = [];
  const t = nowStr(); const endMs = Date.now() + 60 * 60 * 1000;
  const endTimeStr = new Date(endMs).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', timeZone: KR_TZ, hour12: false });
  let next = null;
  for (const candidate of queue) {
    if ((await hasActiveUsage(candidate.phone)) || (await pcUsesToday(candidate.phone)) >= PC_DAILY_LIMIT) {
      skipped.push(candidate.name);
      continue;
    }
    if (!checkOwner(req, res, 'pc_queue:' + candidate.id, candidate.phone)) return;
    // PC를 먼저 free===true 조건으로 선점하고, 그다음 대기열에서 뺀다.
    // (PC 선점에 실패해도 대기자가 대기열에서 사라지지 않도록)
    const { data: claimed, error: claimErr } = await supabase.from('pc_status')
      .update({ free: false, user_name: candidate.name, phone: candidate.phone, start_time: t, end_time: endTimeStr, end_ms: endMs })
      .eq('pc_key', pcKey).eq('free', true).select();
    if (claimErr) return res.status(500).json({ error: claimErr.message });
    if (!claimed || claimed.length === 0) return res.status(409).json({ error: '이미 사용 중인 PC입니다' });
    const { data: removed } = await supabase.from('pc_queue').delete().eq('id', candidate.id).select();
    if (!removed || removed.length === 0) {
      // 다른 요청이 이 대기자를 먼저 배정함 — PC 선점을 되돌리고 다음 대기자 확인
      await supabase.from('pc_status').update({ free: true, user_name: null, phone: null, start_time: null, end_time: null, end_ms: null }).eq('pc_key', pcKey);
      continue;
    }
    next = candidate;
    break;
  }
  if (!next) {
    await refreshAndBroadcast();
    return res.status(400).json({ error: `배정 가능한 대기자 없음${req.isAdmin && skipped.length ? ` (다른 시설 이용 중 또는 오늘 이용 횟수 소진: ${skipped.join(', ')})` : ''}` });
  }
  await supabase.from('records').insert({ date: todayStr(), time: t, name: next.name, phone: next.phone, facility: 'PC', booth: pcKey, game: '-', active: true, grade: next.grade||'-', gender: next.gender||'-' });
  if (pcTimers[pcKey]) clearTimeout(pcTimers[pcKey]);
  pcTimers[pcKey] = setTimeout(() => endPC(pcKey, true), 60 * 60 * 1000);
  setPCCommand(pcKey, 'wakeup');
  const skipMsg = skipped.length ? ` (${skipped.join(', ')}님은 다른 시설 이용 중 등으로 순서 유지)` : '';
  await refreshAndBroadcast('notify', { type: 'queue_assign', message: `대기자 ${next.name} → ${pcKey} 자동 배정 완료 💡 켜기 명령 전송${skipMsg}` });
  res.json({ ok: true, name: next.name });
});

// ===================== API: 코인노래방 대기 =====================
app.post('/api/karaoke/queue', rateLimit(), async (req, res) => {
  let { name, phone, grade } = req.body;
  if (!name || !phone) return res.status(400).json({ error: '필수 항목 누락' });
  name = sanitizeText(name, 30); phone = formatPhone(sanitizeText(phone, 20)); grade = sanitizeText(grade, 20);
  if (!name || !phone) return res.status(400).json({ error: '필수 항목 누락' });
  if (await hasActiveUsage(phone)) return res.status(409).json({ error: '이미 다른 시설을 이용 중입니다' });
  if (await inAnyQueue(phone)) return res.status(409).json({ error: '이미 대기 중입니다. 대기는 한 곳만 걸 수 있어요' });
  if ((await checkMissed(req, res, phone)) === null) return;
  await supabase.from('karaoke_queue').insert({ name, phone, time: nowStr(), grade: grade || '-' });
  const state = await refreshAndBroadcast('notify', { type: 'karaoke_queue', message: `코인노래방 대기 — ${name} ${grade||''}` });
  res.json({ ok: true, position: state.karaokeQueue.length });
});

app.post('/api/karaoke/queue-assign', requireAdmin, async (req, res) => {
  const { booth } = req.body;
  if (!booth) return res.status(400).json({ error: 'booth 필요' });
  if (boothRequested(booth)) return res.status(409).json({ error: '승인을 기다리는 신청이 있는 부스입니다' });
  const { data: queue } = await supabase.from('karaoke_queue').select('*').order('id').limit(1);
  if (!queue?.length) return res.status(400).json({ error: '대기자 없음' });
  const next = queue[0];
  const { data: removed } = await supabase.from('karaoke_queue').delete().eq('id', next.id).select();
  if (!removed || removed.length === 0) return res.status(409).json({ error: '이미 배정 처리된 대기자입니다' });
  const t = nowStr();
  const { data: rec } = await supabase.from('records').insert({
    date: todayStr(), time: t, name: next.name, phone: next.phone,
    facility: '코인노래방', booth, game: micNote(booth, false), active: true,
    grade: next.grade || '-', gender: next.gender || '-', headcount: next.headcount || 1,
  }).select().single();
  // 대기하던 팀도 키오스크에서 이용 안내에 동의하도록 승인된 신청으로 올린다
  if (rec) {
    lastRequestId = Math.max(Date.now(), lastRequestId + 1);
    karaokeRequests.push({
      id: lastRequestId, name: rec.name, phone: rec.phone, booth, time: t, grade: rec.grade, gender: rec.gender, headcount: rec.headcount,
      status: 'approved', by: '대기 배정', reason: '', expiresAt: 0, closedAt: Date.now(), recordId: rec.id,
    });
  }
  await refreshAndBroadcast('notify', { type: 'queue_assign', message: `🎤 대기자 ${next.name} → 코인노래방 ${booth} 배정 완료` });
  res.json({ ok: true });
});

app.post('/api/karaoke/queue-remove', (req, res) => cancelQueue('karaoke_queue', req, res));

// ===================== 코인노래방 이용 신청 → 선생님 승인 =====================
// 신청은 최대 10분만 쓰이므로 메모리에만 둔다. (서버가 다시 시작되면 대기 중인 신청은 사라지고 다시 신청하면 된다)
const KARAOKE = '코인노래방';
const KARAOKE_BOOTHS = ['1번 부스', '2번 부스'];
const KARAOKE_MICS = { '1번 부스': 'MIC 1, 2', '2번 부스': 'MIC 3, 4' };
const REQUEST_TTL_MS = 10 * 60000;   // 응답이 없으면 자동 취소
const REQUEST_SHOW_MS = 3 * 60000;   // 처리 결과를 화면에 보여주는 시간
const karaokeRequests = [];          // getState가 이 배열을 그대로 참조하므로 새 배열로 바꾸지 말 것
let lastRequestId = 0;

function closeRequest(r, status, by, reason) {
  r.status = status; r.by = by || ''; r.reason = reason || ''; r.closedAt = Date.now();
}
function sweepRequests() {
  const now = Date.now();
  for (let i = karaokeRequests.length - 1; i >= 0; i--) {
    const r = karaokeRequests[i];
    if (r.status === 'pending' && now >= r.expiresAt) closeRequest(r, 'expired');
    // 승인됐지만 아직 동의하지 않았으면 동의 화면을 더 오래 남겨 둔다
    if (r.closedAt && now - r.closedAt > (r.status === 'approved' ? REQUEST_TTL_MS : REQUEST_SHOW_MS)) karaokeRequests.splice(i, 1);
  }
}
setInterval(sweepRequests, 5000);
// 승인 처리 중(processing)인 신청도 자리를 잡고 있는 것으로 본다
const isOpenRequest = r => r.status === 'pending' || r.status === 'processing';
const boothRequested = booth => karaokeRequests.some(r => r.booth === booth && isOpenRequest(r));
async function boothInUse(booth) {
  const { data, error } = await supabase.from('records').select('id')
    .eq('facility', KARAOKE).eq('booth', booth).eq('date', todayStr()).eq('active', true).limit(1);
  if (error) throw new Error(error.message);
  return data.length > 0;
}

app.post('/api/karaoke/request', rateLimit(), async (req, res) => {
  try {
    const b = req.body || {};
    const name = sanitizeText(b.name, 30);
    const phone = formatPhone(sanitizeText(b.phone, 20) || '');
    const { booth } = b;
    if (!name || !phone) return res.status(400).json({ error: '필수 항목 누락' });
    if (phone.replace(/\D/g, '').length < 10) return res.status(400).json({ error: '연락처를 끝까지 입력해 주세요' });
    const idx = KARAOKE_BOOTHS.indexOf(booth);
    if (idx < 0) return res.status(400).json({ error: '부스를 선택해 주세요' });
    const state = await getState();
    if ((state.facilityStatus['karaoke' + (idx + 1)] || {}).inspection) return res.status(409).json({ error: '점검 중인 부스입니다' });
    if (await hasActiveUsage(phone)) return res.status(409).json({ error: '이미 다른 시설을 이용 중입니다' });
    if (await boothInUse(booth)) return res.status(409).json({ error: '이미 이용 중인 부스입니다' });
    const missed = await checkMissed(req, res, phone);
    if (missed === null) return;
    if (await heldForQueue(req, 'karaoke_queue')) return res.status(409).json({ error: '대기하던 사람이 먼저예요. 대기를 걸어 주세요' });
    // 여기부터 push까지는 기다리는 작업이 없어 동시에 신청해도 한 팀만 통과한다
    sweepRequests();
    if (boothRequested(booth)) return res.status(409).json({ error: '다른 팀이 승인을 기다리는 부스입니다' });
    if (karaokeRequests.some(r => r.phone === phone && isOpenRequest(r))) return res.status(409).json({ error: '이미 승인을 기다리는 신청이 있습니다' });
    const now = Date.now();
    lastRequestId = Math.max(now, lastRequestId + 1);
    const r = {
      id: lastRequestId, name, phone, booth, time: nowStr(),
      grade: sanitizeText(b.grade, 20) || '-', gender: sanitizeText(b.gender, 20) || '-',
      headcount: Math.min(40, Math.max(1, Math.floor(Number(b.headcount)) || 1)),
      status: 'pending', by: '', reason: '', expiresAt: now + REQUEST_TTL_MS, closedAt: 0,
    };
    karaokeRequests.push(r);
    pushToStaff().catch(e => console.error('[알림 오류]', e.message));
    res.json({ ok: true, id: r.id, missed });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/karaoke/request-cancel', (req, res) => {
  sweepRequests();
  const r = karaokeRequests.find(x => x.id === Number((req.body || {}).id));
  if (!r || r.status !== 'pending') return res.status(409).json({ error: '이미 처리된 신청입니다' });
  if (!checkOwner(req, res, 'karaoke_request:' + r.id, r.phone)) return;
  closeRequest(r, 'cancelled');
  res.json({ ok: true });
});

// 승인된 뒤 키오스크에서 이용 안내(마이크 커버, 분실·파손 책임)에 동의하면 이용기록부에 남긴다.
// 기록은 승인할 때 이미 만들어지므로, 동의하지 않고 마이크를 가져가도 누구인지 남는다.
const micNote = (booth, agreed) => `${KARAOKE_MICS[booth] || 'MIC'} ${agreed ? '동의함' : '동의 전'}`;
app.post('/api/karaoke/agree', rateLimit(), async (req, res) => {
  sweepRequests();
  const r = karaokeRequests.find(x => x.id === Number((req.body || {}).id));
  if (!r || !['approved', 'agreed'].includes(r.status)) return res.status(409).json({ error: '승인된 신청이 아닙니다. 선생님께 문의해 주세요' });
  if (r.status === 'approved') {
    const { error } = await supabase.from('records').update({ game: micNote(r.booth, true) }).eq('id', r.recordId);
    if (error) return res.status(500).json({ error: '저장하지 못했습니다. 다시 눌러주세요' });
    closeRequest(r, 'agreed', r.by);
    invalidateCache();
  }
  res.json({ ok: true });
});

// ===================== 이용시간 자동 종료 / 미반납 기록 =====================
// PC 말고 다른 시설은 반납을 누르지 않으면 계속 '이용중'으로 남아 빈자리가 막힌다.
// 이용시간이 지나면 자동으로 끝내고 게임 칸에 '미반납'을 붙인다. 노래방은 마이크를 확인해야 하므로 자동으로 끝내지 않는다.
const FAC_LIMIT_MIN = { '코인노래방': 60, '닌텐도': 60, '오락기': 60, '포켓볼': 60, '보드게임': 120 };
const MISSED = '미반납';
const MISSED_LIMIT = 3;   // 최근 MISSED_DAYS일 동안 이만큼 쌓이면 키오스크 등록을 막고 직원에게 보낸다
const MISSED_DAYS = 30;

// "2026. 12. 9." + "17:23:05" (한국 시간) → ms
function startMsOf(date, time) {
  const d = /(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})/.exec(date || '');
  const t = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(time || '00:00:00');
  if (!d || !t) return null;
  return Date.UTC(+d[1], +d[2] - 1, +d[3], +t[1] - 9, +t[2], +(t[3] || 0));
}
function recordEndMs(r) {
  const lim = FAC_LIMIT_MIN[r.facility];
  const s = lim ? startMsOf(r.date, r.time) : null;
  return s === null ? null : s + lim * 60000;
}
const hhmm = ms => new Date(ms).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', timeZone: KR_TZ, hour12: false });
const withMissed = game => (game && game !== '-' ? game + ' · ' : '') + MISSED;

// 이미 끝났어야 하는 이용(rows)을 미반납으로 끝낸다
async function endAsMissed(rows) {
  let n = 0;
  for (const r of rows) {
    const { data } = await supabase.from('records')
      .update({ active: false, end_time: hhmm(recordEndMs(r) || Date.now()), game: withMissed(r.game) })
      .eq('id', r.id).eq('active', true).select();
    if (data && data.length) n++;
  }
  return n;
}
let autoEndBusy = false;
async function autoEndTick() {
  if (autoEndBusy) return;
  autoEndBusy = true;
  try {
    const { data, error } = await supabase.from('records').select('*').eq('active', true).neq('facility', 'PC');
    if (error) throw new Error(error.message);
    const now = Date.now();
    const due = data.filter(r => r.facility !== KARAOKE && recordEndMs(r) !== null && recordEndMs(r) <= now);
    if (due.length && await endAsMissed(due)) {
      console.log(`[자동 종료] 이용시간이 지난 ${due.length}건을 미반납으로 종료`);
      await refreshAndBroadcast();
    }
  } catch (e) { console.error('[자동 종료 오류]', e.message); }
  autoEndBusy = false;
}
setInterval(autoEndTick, 30000);

async function missedCount(phone) {
  if (String(phone || '').replace(/\D/g, '').length < 4) return 0;
  const { data, error } = await supabase.from('records').select('date, game').eq('phone', phone).like('game', '%' + MISSED);
  if (error) return 0;
  const since = Date.now() - MISSED_DAYS * 864e5;
  return data.filter(r => (startMsOf(r.date) || 0) >= since).length;
}
// 등록 전에 부른다. 막아야 하면 응답을 보내고 null, 아니면 미반납 횟수(경고용)를 돌려준다.
async function checkMissed(req, res, phone) {
  if (req.isAdmin) return 0;
  const n = await missedCount(phone);
  if (n >= MISSED_LIMIT) {
    res.status(403).json({ error: `반납하지 않은 기록이 ${n}번 있어요. 선생님께 말씀해 주세요` });
    return null;
  }
  return n;
}

app.get('/api/missed', requireAdmin, async (req, res) => {
  res.header('Cache-Control', 'no-store');
  const { data, error } = await supabase.from('records').select('date, name, phone, facility, game').like('game', '%' + MISSED);
  if (error) return res.status(500).json({ error: error.message });
  const since = Date.now() - MISSED_DAYS * 864e5;
  const by = new Map();
  for (const r of data) {
    if ((startMsOf(r.date) || 0) < since) continue;
    const p = by.get(r.phone) || { phone: r.phone, name: r.name, count: 0, last: '', lastFacility: '' };
    p.count++; p.name = r.name; p.last = r.date; p.lastFacility = r.facility;
    by.set(r.phone, p);
  }
  res.json({ limit: MISSED_LIMIT, days: MISSED_DAYS, people: [...by.values()].sort((a, b) => b.count - a.count) });
});
// 직원이 이야기를 나눈 뒤 '확인 처리'하면 횟수에서 빠진다 (기록에는 '미반납 확인됨'으로 남음)
app.post('/api/missed/clear', requireAdmin, async (req, res) => {
  const phone = String((req.body || {}).phone || '');
  if (!phone) return res.status(400).json({ error: '연락처 필요' });
  const { data, error } = await supabase.from('records').select('id, game').eq('phone', phone).like('game', '%' + MISSED);
  if (error) return res.status(500).json({ error: error.message });
  for (const r of data) await supabase.from('records').update({ game: r.game + ' 확인됨' }).eq('id', r.id);
  res.json({ ok: true, cleared: data.length });
});

// ===================== 대기 호출 =====================
// 자리가 나면 대기 순서대로 키오스크에 크게 부르고, 5분 안에 [사용하기]를 누르지 않으면 대기를 자동 취소한다.
// 부른 사람 몫의 자리는 다른 사람이 바로 등록하지 못하게 비워 둔다.
const CALL_MS = 5 * 60000;
const queueCalls = new Map();        // 'pc_queue:12' → 호출 마감 시각(ms)
const QUEUE_DEFS = {
  pc_queue: { key: 'pcQueue', label: 'PC' },
  karaoke_queue: { key: 'karaokeQueue', label: '코인노래방' },
  pool_queue: { key: 'poolQueue', label: '포켓볼' },
};
// 지금 비어 있고 바로 쓸 수 있는 자리
function freeSlots(table, state) {
  const fs = id => (state.facilityStatus[id] || {}).inspection;
  const inUse = (fac, booth) => state.records.some(r => r.active && r.facility === fac && r.booth === booth);
  if (table === 'pc_queue') return Object.keys(PC_CONFIG).filter((k, i) => state.pcStatus[k] && state.pcStatus[k].free && !fs('pc' + (i + 1)));
  if (table === 'karaoke_queue') return KARAOKE_BOOTHS.filter((b, i) => !fs('karaoke' + (i + 1)) && !inUse(KARAOKE, b) && !boothRequested(b));
  return fs('pool') ? [] : ['1다이'].filter(b => !inUse('포켓볼', b));
}
const callsFor = table => [...queueCalls.keys()].filter(k => k.startsWith(table + ':')).length;
// 대기하는 사람을 위해 남겨 둔 자리가 있으면 true (관리자는 상관없음)
async function heldForQueue(req, table) {
  if (req.isAdmin) return false;
  const state = await getState();
  const waiting = (state[QUEUE_DEFS[table].key] || []).length;
  return waiting > 0 && freeSlots(table, state).length <= callsFor(table);
}
function withCalls(state) {
  const add = (table, list) => list.map(x => ({ ...x, calledUntil: queueCalls.get(table + ':' + x.id) || null }));
  return { ...state, pcQueue: add('pc_queue', state.pcQueue), karaokeQueue: add('karaoke_queue', state.karaokeQueue), poolQueue: add('pool_queue', state.poolQueue) };
}
let callBusy = false;
async function callTick() {
  if (callBusy) return;
  callBusy = true;
  try {
    let changed = false;
    const now = Date.now();
    for (const [key, until] of queueCalls) {
      if (until > now) continue;
      const [table, id] = key.split(':');
      queueCalls.delete(key);
      await supabase.from(table).delete().eq('id', id);
      console.log(`[대기 자동 취소] ${QUEUE_DEFS[table].label} 호출 5분 응답 없음`);
      changed = true;
    }
    if (changed) invalidateCache();
    const state = await getState();
    for (const table of Object.keys(QUEUE_DEFS)) {
      const list = state[QUEUE_DEFS[table].key] || [];
      // 배정·취소되어 대기열에서 사라진 호출 정리
      for (const key of [...queueCalls.keys()]) {
        if (key.startsWith(table + ':') && !list.some(x => key === table + ':' + x.id)) queueCalls.delete(key);
      }
      let need = freeSlots(table, state).length - callsFor(table);
      for (const x of list) {
        if (need <= 0) break;
        if (queueCalls.has(table + ':' + x.id)) continue;
        // 다른 시설을 이용 중이거나 PC 횟수를 다 쓴 사람은 건너뛰고 순서를 유지한다
        if (await hasActiveUsage(x.phone)) continue;
        if (table === 'pc_queue' && (await pcUsesToday(x.phone)) >= PC_DAILY_LIMIT) continue;
        queueCalls.set(table + ':' + x.id, Date.now() + CALL_MS);
        console.log(`[대기 호출] ${QUEUE_DEFS[table].label}`);
        need--; changed = true;
      }
    }
    if (changed) await refreshAndBroadcast();
  } catch (e) { console.error('[대기 호출 오류]', e.message); }
  callBusy = false;
}
setInterval(callTick, 5000);

// 부른 사람이 키오스크에서 [사용하기] (연락처 뒤 4자리 확인)
app.post('/api/queue/claim', rateLimit(), async (req, res) => {
  try {
    const { table } = req.body || {};
    const id = Number((req.body || {}).id);
    if (!QUEUE_DEFS[table] || !Number.isInteger(id)) return res.status(400).json({ error: '잘못된 요청' });
    const key = table + ':' + id;
    if (!(queueCalls.get(key) > Date.now())) return res.status(409).json({ error: '호출 시간이 지났거나 아직 차례가 아닙니다' });
    const { data } = await supabase.from(table).select('*').eq('id', id).limit(1);
    const q = data && data[0];
    if (!q) { queueCalls.delete(key); return res.status(404).json({ error: '이미 취소되었거나 배정된 대기입니다' }); }
    if (!checkOwner(req, res, key, q.phone)) return;
    if (await hasActiveUsage(q.phone)) return res.status(409).json({ error: '이미 다른 시설을 이용 중입니다' });
    invalidateCache();
    const slot = freeSlots(table, await getState(true))[0];
    if (!slot) return res.status(409).json({ error: '자리가 아직 비지 않았습니다. 잠시 후 다시 눌러 주세요' });
    const t = nowStr();
    let msg;
    if (table === 'pc_queue') {
      if ((await pcUsesToday(q.phone)) >= PC_DAILY_LIMIT) return res.status(403).json({ error: `오늘 PC 이용 횟수(${PC_DAILY_LIMIT}회)를 모두 사용하셨습니다` });
      const endMs = Date.now() + 60 * 60000;
      const { data: claimed } = await supabase.from('pc_status')
        .update({ free: false, user_name: q.name, phone: q.phone, start_time: t, end_time: hhmm(endMs), end_ms: endMs })
        .eq('pc_key', slot).eq('free', true).select();
      if (!claimed || !claimed.length) return res.status(409).json({ error: '다시 눌러 주세요' });
      await supabase.from(table).delete().eq('id', id);
      await supabase.from('records').insert({ date: todayStr(), time: t, name: q.name, phone: q.phone, facility: 'PC', booth: slot, game: '-', active: true, grade: q.grade || '-', gender: q.gender || '-' });
      if (pcTimers[slot]) clearTimeout(pcTimers[slot]);
      pcTimers[slot] = setTimeout(() => endPC(slot, true), 60 * 60000);
      setPCCommand(slot, 'wakeup');
      msg = `${slot} 이용 시작! (${hhmm(endMs)}까지)`;
    } else if (table === 'karaoke_queue') {
      // 노래방은 대기했더라도 선생님 승인과 이용 동의를 거친다
      lastRequestId = Math.max(Date.now(), lastRequestId + 1);
      karaokeRequests.push({
        id: lastRequestId, name: q.name, phone: q.phone, booth: slot, time: t, grade: q.grade || '-', gender: q.gender || '-',
        headcount: q.headcount || 1, status: 'pending', by: '', reason: '', expiresAt: Date.now() + REQUEST_TTL_MS, closedAt: 0,
      });
      await supabase.from(table).delete().eq('id', id);
      pushToStaff().catch(e => console.error('[알림 오류]', e.message));
      msg = `${slot} 신청! 선생님 승인을 기다려 주세요`;
    } else {
      await supabase.from(table).delete().eq('id', id);
      await supabase.from('records').insert({ date: todayStr(), time: t, name: q.name, phone: q.phone, facility: '포켓볼', booth: slot, game: '-', active: true, grade: q.grade || '-', gender: q.gender || '-', headcount: q.headcount || 1 });
      msg = `포켓볼 ${slot} 이용 시작!`;
    }
    queueCalls.delete(key);
    await refreshAndBroadcast();
    res.json({ ok: true, message: msg });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// 대기는 한 사람당 하나만
async function inAnyQueue(phone) {
  for (const table of Object.keys(QUEUE_DEFS)) {
    const { data } = await supabase.from(table).select('id').eq('phone', phone).limit(1);
    if (data && data.length) return true;
  }
  return false;
}

// ===================== 선생님 휴대폰 (승인 화면) =====================
// 관리자 화면에서 만든 1회용 번호로 휴대폰을 등록하면 그 휴대폰만의 토큰을 준다.
// 이 토큰으로는 노래방 신청 확인·승인만 할 수 있다. (관리자 비밀번호를 휴대폰에 넣지 않기 위함)
const ENROLL_MS = 10 * 60000;
const enrollCodes = new Map();       // 번호 → { name, exp }
let staffDevices = new Map();        // id → { id, name, token_hash, subscription }
let vapid = null;                    // { publicKey, privateJwk }
let staffStoreError = '아직 불러오지 않았습니다';
let staffStoreLoading = null;
const sha256 = v => crypto.createHash('sha256').update(String(v)).digest('hex');

async function loadVapid() {
  const read = async () => {
    const { data, error } = await supabase.from('app_settings').select('*').eq('key', 'vapid').limit(1);
    if (error) throw new Error(error.message);
    return data[0] && data[0].value;
  };
  const saved = await read();
  if (saved) return saved;
  const privateJwk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(privateJwk.x, 'base64url'), Buffer.from(privateJwk.y, 'base64url')]).toString('base64url');
  const { error } = await supabase.from('app_settings').insert({ key: 'vapid', value: { publicKey, privateJwk } });
  // 배포가 겹쳐 다른 서버가 먼저 저장했을 수 있으므로 저장된 값을 다시 읽는다
  const now = await read();
  if (!now) throw new Error(error ? error.message : '알림 키를 저장하지 못했습니다');
  return now;
}
// DB 표가 없거나 연결이 안 되면 false. 이때도 관리자 화면에서의 승인은 동작한다.
function ensureStaffStore() {
  if (!staffStoreError) return Promise.resolve(true);
  if (!staffStoreLoading) {
    staffStoreLoading = (async () => {
      try {
        const keys = await loadVapid();
        const { data, error } = await supabase.from('staff_devices').select('*');
        if (error) throw new Error(error.message);
        vapid = keys;
        staffDevices = new Map(data.map(d => [d.id, d]));
        staffStoreError = '';
        return true;
      } catch (e) {
        staffStoreError = e.message || 'DB 오류';
        console.warn('[선생님 휴대폰] 준비 안 됨:', staffStoreError);
        return false;
      } finally { staffStoreLoading = null; }
    })();
  }
  return staffStoreLoading;
}

async function requireDevice(req, res, next) {
  if (!(await ensureStaffStore())) return res.status(503).json({ error: '서버 준비 중입니다. 잠시 후 다시 시도해주세요' });
  const [id, secret] = String(req.headers['x-staff-token'] || '').split('.');
  const d = staffDevices.get(id);
  if (!d || !secret || !safeEqual(sha256(secret), d.token_hash)) return res.status(401).json({ error: '등록되지 않은 휴대폰입니다' });
  req.device = d;
  next();
}
function requireStaff(req, res, next) {
  return req.isAdmin ? next() : requireDevice(req, res, next);
}

app.get('/api/staff/devices', requireAdmin, async (req, res) => {
  res.header('Cache-Control', 'no-store');
  if (!(await ensureStaffStore())) return res.json({ ok: false, error: staffStoreError, devices: [] });
  res.json({ ok: true, devices: [...staffDevices.values()].map(d => ({ id: d.id, name: d.name, push: !!d.subscription })) });
});
app.post('/api/staff/code', requireAdmin, async (req, res) => {
  const name = sanitizeText((req.body || {}).name, 20);
  if (!name) return res.status(400).json({ error: '선생님 이름을 입력해 주세요' });
  if (!(await ensureStaffStore())) return res.status(503).json({ error: 'DB 준비가 필요합니다: ' + staffStoreError });
  for (const [c, v] of enrollCodes) if (v.exp < Date.now()) enrollCodes.delete(c);
  const code = String(crypto.randomInt(0, 1e8)).padStart(8, '0');
  enrollCodes.set(code, { name, exp: Date.now() + ENROLL_MS });
  res.json({ ok: true, code });
});
app.post('/api/staff/enroll', async (req, res) => {
  const key = 'enroll:' + req.ip;
  if (isLocked(key, 10)) return res.status(429).json({ error: '여러 번 틀려 잠겼습니다. 10분 후 다시 시도해주세요' });
  const code = String((req.body || {}).code || '').replace(/\D/g, '');
  const entry = enrollCodes.get(code);
  if (!entry || entry.exp < Date.now()) {
    noteFailure(key);
    return res.status(403).json({ error: '번호가 맞지 않거나 시간이 지났습니다' });
  }
  enrollCodes.delete(code); // 한 번만 쓸 수 있다
  const id = crypto.randomBytes(8).toString('hex');
  const secret = crypto.randomBytes(32).toString('hex');
  const device = { id, name: entry.name, token_hash: sha256(secret), subscription: null };
  const { error } = await supabase.from('staff_devices').insert(device);
  if (error) {
    enrollCodes.set(code, entry);
    return res.status(500).json({ error: error.message });
  }
  staffDevices.set(id, device);
  failures.delete(key);
  res.json({ ok: true, token: id + '.' + secret });
});
app.delete('/api/staff/devices/:id', requireAdmin, async (req, res) => {
  const { error } = await supabase.from('staff_devices').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  staffDevices.delete(req.params.id);
  res.json({ ok: true });
});

app.get('/api/staff/me', requireDevice, (req, res) => {
  res.header('Cache-Control', 'no-store');
  res.json({ ok: true, name: req.device.name, vapidKey: vapid.publicKey });
});
app.get('/api/staff/requests', requireStaff, (req, res) => {
  res.header('Cache-Control', 'no-store');
  sweepRequests();
  res.json({ requests: karaokeRequests.map(r => ({ ...publicRequest(r), grade: r.grade, gender: r.gender, by: r.by })) });
});
app.post('/api/staff/decide', requireStaff, async (req, res) => {
  sweepRequests();
  const { id, approve } = req.body || {};
  if (typeof approve !== 'boolean') return res.status(400).json({ error: '승인 여부가 필요합니다' });
  const r = karaokeRequests.find(x => x.id === Number(id));
  if (!r || r.status !== 'pending') return res.status(409).json({ error: '이미 처리된 신청입니다' });
  const by = req.isAdmin ? '관리자 화면' : req.device.name;
  if (!approve) {
    closeRequest(r, 'rejected', by);
    return res.json({ ok: true });
  }
  r.status = 'processing'; // 두 명이 동시에 눌러도 한 번만 처리된다
  try {
    let blocked = '';
    if (await hasActiveUsage(r.phone)) blocked = '이미 다른 시설을 이용 중입니다';
    else if (await boothInUse(r.booth)) blocked = '이미 이용 중인 부스입니다';
    if (blocked) {
      closeRequest(r, 'rejected', by, blocked);
      return res.status(409).json({ error: blocked + ' (신청이 취소되었습니다)' });
    }
    const { data, error } = await supabase.from('records').insert({
      date: todayStr(), time: nowStr(), name: r.name, phone: r.phone, facility: KARAOKE, booth: r.booth,
      game: micNote(r.booth, false), active: true, grade: r.grade, gender: r.gender, headcount: r.headcount,
    }).select().single();
    if (error) throw new Error(error.message);
    r.recordId = data.id;
  } catch (e) {
    r.status = 'pending'; // 저장하지 못했으면 다시 누를 수 있게 되돌린다
    return res.status(500).json({ error: '저장하지 못했습니다. 다시 눌러주세요' });
  }
  closeRequest(r, 'approved', by);
  console.log(`[노래방 승인] ${r.booth}`);
  await refreshAndBroadcast().catch(e => console.error(e.message));
  res.json({ ok: true });
});

// ===================== 휴대폰 알림 (Web Push) =====================
// 내용 없는 신호만 보내고, 알림 문구는 휴대폰이 서버에서 직접 읽는다. (이용자 정보가 구글·애플 알림 서버를 거치지 않는다)
const PUSH_HOSTS = /^(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/;
function pushUrl(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && PUSH_HOSTS.test(u.hostname) ? u : null;
  } catch (e) { return null; }
}
function vapidHeader(url) {
  const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = enc({ typ: 'JWT', alg: 'ES256' }) + '.' + enc({
    aud: url.origin, exp: Math.floor(Date.now() / 1000) + 6 * 3600, sub: 'https://gwycc-production.up.railway.app',
  });
  const key = crypto.createPrivateKey({ key: vapid.privateJwk, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(body), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `vapid t=${body}.${sig}, k=${vapid.publicKey}`;
}
async function saveSubscription(device, subscription) {
  const { error } = await supabase.from('staff_devices').update({ subscription }).eq('id', device.id);
  if (error) throw new Error(error.message);
  device.subscription = subscription;
}
async function pushTo(device) {
  const endpoint = device.subscription && device.subscription.endpoint;
  const url = pushUrl(endpoint);
  if (!url) return false;
  const r = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { TTL: String(REQUEST_TTL_MS / 1000), Urgency: 'high', Authorization: vapidHeader(url) },
  });
  if (r.ok) return true;
  console.warn(`[알림 실패] ${url.hostname} ${r.status}`);
  // 404/410: 휴대폰에서 알림을 끄거나 앱을 지운 경우
  if ((r.status === 404 || r.status === 410) && device.subscription && device.subscription.endpoint === endpoint) await saveSubscription(device, null);
  return false;
}
async function pushToStaff() {
  if (!(await ensureStaffStore())) return;
  await Promise.all([...staffDevices.values()].map(d => pushTo(d).catch(e => console.warn('[알림 실패]', e.message))));
}
app.post('/api/staff/subscribe', requireDevice, async (req, res) => {
  const endpoint = (req.body || {}).endpoint;
  if (typeof endpoint !== 'string' || endpoint.length > 1000 || !pushUrl(endpoint)) return res.status(400).json({ error: '지원하지 않는 브라우저입니다' });
  try {
    // 같은 휴대폰을 다시 등록했으면 알림이 두 번 가지 않게 예전 것을 지운다
    for (const d of staffDevices.values()) {
      if (d !== req.device && d.subscription && d.subscription.endpoint === endpoint) await saveSubscription(d, null);
    }
    await saveSubscription(req.device, { endpoint });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/staff/test', rateLimit(), requireDevice, async (req, res) => {
  try {
    if (await pushTo(req.device)) return res.json({ ok: true });
  } catch (e) { console.warn('[시험 알림 실패]', e.message); }
  res.status(502).json({ error: '알림을 보내지 못했습니다. [알림 받기]를 다시 눌러주세요' });
});

// ===================== API: 포켓볼 대기 =====================
app.post('/api/pool/queue', rateLimit(), async (req, res) => {
  let { name, phone, grade } = req.body;
  if (!name || !phone) return res.status(400).json({ error: '필수 항목 누락' });
  name = sanitizeText(name, 30); phone = formatPhone(sanitizeText(phone, 20)); grade = sanitizeText(grade, 20);
  if (!name || !phone) return res.status(400).json({ error: '필수 항목 누락' });
  if (await hasActiveUsage(phone)) return res.status(409).json({ error: '이미 다른 시설을 이용 중입니다' });
  if (await inAnyQueue(phone)) return res.status(409).json({ error: '이미 대기 중입니다. 대기는 한 곳만 걸 수 있어요' });
  if ((await checkMissed(req, res, phone)) === null) return;
  await supabase.from('pool_queue').insert({ name, phone, time: nowStr(), grade: grade || '-' });
  const state = await refreshAndBroadcast('notify', { type: 'pool_queue', message: `포켓볼 대기 등록 — ${name} ${grade||''}` });
  res.json({ ok: true, position: state.poolQueue.length });
});

app.post('/api/pool/queue-assign', requireAdmin, async (req, res) => {
  const { booth } = req.body;
  if (!booth) return res.status(400).json({ error: 'booth 필요' });
  const { data: queue } = await supabase.from('pool_queue').select('*').order('id').limit(1);
  if (!queue?.length) return res.status(400).json({ error: '대기자 없음' });
  const next = queue[0];
  const { data: removed } = await supabase.from('pool_queue').delete().eq('id', next.id).select();
  if (!removed || removed.length === 0) return res.status(409).json({ error: '이미 배정 처리된 대기자입니다' });
  const t = nowStr();
  await supabase.from('records').insert({
    date: todayStr(), time: t, name: next.name, phone: formatPhone(next.phone),
    facility: '포켓볼', booth, game: '-', active: true,
    grade: next.grade || '-', gender: next.gender || '-', headcount: next.headcount || 1,
  });
  await refreshAndBroadcast('notify', { type: 'queue_assign', message: `🎱 대기자 ${next.name} → 포켓볼 ${booth} 배정 완료` });
  res.json({ ok: true });
});

app.post('/api/pool/queue-remove', (req, res) => cancelQueue('pool_queue', req, res));

// ===================== API: 일반 종료 =====================
// { id, last4 }: 그 기록 하나만 반납 (보드게임은 모든 팀의 booth가 '자유이용'이라 booth로 끝내면 전부 종료됨)
// { facility, booth }: 부스 전체 종료 — 관리자 전용
app.post('/api/end', async (req, res) => {
  const { facility, booth } = req.body;
  if (req.body.id !== undefined) {
    const id = Number(req.body.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: '잘못된 id' });
    const { data } = await supabase.from('records').select('id, facility, phone, active').eq('id', id).limit(1);
    const rec = data && data[0];
    if (!rec || !rec.active) return res.status(404).json({ error: '이미 반납된 이용입니다' });
    if (rec.facility === 'PC') return res.status(400).json({ error: 'PC는 PC 반납을 이용해주세요' });
    if (!checkOwner(req, res, 'record:' + id, rec.phone)) return;
    const { error } = await supabase.from('records').update({ active: false, end_time: nowStr() }).eq('id', id).eq('active', true);
    if (error) return res.status(500).json({ error: error.message });
    await refreshAndBroadcast();
    return res.json({ ok: true });
  }
  if (!req.isAdmin) return res.status(401).json({ error: '화면을 새로고침한 뒤 다시 시도해주세요' });
  if (!facility || !booth) return res.status(400).json({ error: '필수 항목 누락' });
  const { data: open } = await supabase.from('records').select('*').eq('facility', facility).eq('booth', booth).eq('active', true);
  await endAsMissed((open || []).filter(r => recordEndMs(r) !== null && recordEndMs(r) <= Date.now()));
  await supabase.from('records').update({ active: false, end_time: nowStr() }).eq('facility', facility).eq('booth', booth).eq('active', true);
  await refreshAndBroadcast();
  res.json({ ok: true });
});

// ===================== PC 전원 상태 =====================
let pcPowerStatus = {
  PC1:{on:false,lastSeen:null},PC2:{on:false,lastSeen:null},
  PC3:{on:false,lastSeen:null},PC4:{on:false,lastSeen:null},
  PC5:{on:false,lastSeen:null},PC6:{on:false,lastSeen:null},
};

app.post('/api/pc/heartbeat', (req, res) => {
  const { pcKey } = req.body;
  if (!pcKey || !pcPowerStatus[pcKey]) return res.status(400).json({ error: '잘못된 PC' });
  pcPowerStatus[pcKey] = { on: true, lastSeen: Date.now() };
  res.json({ ok: true });
});

setInterval(() => {
  let changed = false;
  Object.keys(pcPowerStatus).forEach(k => {
    const s = pcPowerStatus[k];
    if (s.on && s.lastSeen && Date.now() - s.lastSeen > 10000) {
      pcPowerStatus[k].on = false;
      changed = true;
      console.log(`[전원감지] ${k} 꺼짐 감지`);
    }
  });
  if (changed) broadcast('power', pcPowerStatus);
}, 5000);

app.get('/api/pc/power', (req, res) => {
  res.json(pcPowerStatus);
});

// ===================== PC 원격제어 =====================
const PC_CONFIG = {
  PC1: { mac: '10-FF-E0-9A-E3-D9', ip: '192.168.0.121' },
  PC2: { mac: '74-56-3C-EA-52-85', ip: '192.168.0.122' },
  PC3: { mac: '74-56-3C-EF-A0-8D', ip: '192.168.0.123' },
  PC4: { mac: '10-FF-E0-9A-E3-DA', ip: '192.168.0.124' },
  PC5: { mac: '10-FF-E0-4C-19-20', ip: '192.168.0.125' },
  PC6: { mac: '74-56-3C-EA-50-67', ip: '192.168.0.126' },
};

let pcCommands = {};
let lastShutdownAt = {};
let pendingWakeTimers = {};
// 종료 명령 후 최소 이 시간(ms)이 지나야 켜기 명령을 실제로 내보냄
// (PC가 완전히 꺼지기 전에 매직 패킷이 도착하면 씹힐 수 있어 안전 지연을 둠)
const WAKE_SAFETY_DELAY_MS = 15000;

function registerCommand(pcKey, cmd) {
  pcCommands[pcKey] = {
    command: cmd,
    retryLeft: 5,
    expireAt: Date.now() + 30000
  };
  console.log(`[명령 등록] ${pcKey}: ${cmd} (5회 재시도, 30초 유효)`);
}

function setPCCommand(pcKey, cmd) {
  if (cmd === 'shutdown') {
    lastShutdownAt[pcKey] = Date.now();
    if (pendingWakeTimers[pcKey]) { clearTimeout(pendingWakeTimers[pcKey]); delete pendingWakeTimers[pcKey]; }
    registerCommand(pcKey, 'shutdown');
    return;
  }
  if (cmd === 'wakeup') {
    const sinceShutdown = Date.now() - (lastShutdownAt[pcKey] || 0);
    if (sinceShutdown < WAKE_SAFETY_DELAY_MS) {
      const wait = WAKE_SAFETY_DELAY_MS - sinceShutdown;
      if (pendingWakeTimers[pcKey]) clearTimeout(pendingWakeTimers[pcKey]);
      console.log(`[켜기 지연] ${pcKey}: 방금 종료 명령 전송됨 — ${Math.ceil(wait / 1000)}초 후 켜기 명령 등록`);
      pendingWakeTimers[pcKey] = setTimeout(() => {
        delete pendingWakeTimers[pcKey];
        registerCommand(pcKey, 'wakeup');
      }, wait);
      return;
    }
  }
  registerCommand(pcKey, cmd);
}

app.get('/api/pc/command/:pcKey', (req, res) => {
  const { pcKey } = req.params;
  const entry = pcCommands[pcKey];
  if (!entry) return res.json({ pcKey, command: null });
  if (Date.now() > entry.expireAt) {
    delete pcCommands[pcKey];
    console.log(`[명령 만료] ${pcKey}`);
    return res.json({ pcKey, command: null });
  }
  entry.retryLeft--;
  console.log(`[명령 전달] ${pcKey}: ${entry.command} (남은 재시도: ${entry.retryLeft})`);
  if (entry.retryLeft <= 0) delete pcCommands[pcKey];
  res.json({ pcKey, command: entry.command });
});

app.get('/api/pc/commands', (req, res) => {
  const commands = { ...pcCommands };
  Object.keys(pcCommands).forEach(k => { pcCommands[k] = null; });
  res.json(commands);
});

// 아래 두 엔드포인트는 관리자 화면의 수동 PC 켜기/끄기 버튼 전용입니다.
// (세션 시작/종료 시 자동 켜기/끄기는 /api/pc/start, /api/pc/end 내부에서 별도로 처리됩니다)
app.post('/api/pc/wakeup', requireAdmin, async (req, res) => {
  const { pcKey } = req.body;
  if (!PC_CONFIG[pcKey]) return res.status(400).json({ error: '잘못된 PC' });
  setPCCommand(pcKey, 'wakeup');
  broadcast('notify', { type: 'pc_wakeup', message: `💡 ${pcKey} 켜기 명령 전송` });
  res.json({ ok: true, mac: PC_CONFIG[pcKey].mac });
});

app.post('/api/pc/shutdown', requireAdmin, async (req, res) => {
  const { pcKey } = req.body;
  if (!PC_CONFIG[pcKey]) return res.status(400).json({ error: '잘못된 PC' });
  setPCCommand(pcKey, 'shutdown');
  broadcast('notify', { type: 'pc_shutdown', message: `🔴 ${pcKey} 끄기 명령 전송` });
  res.json({ ok: true });
});

// ===================== API: 기록 삭제 (관리자 전용) =====================
app.delete('/api/record/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: 'id 필요' });
  const { error } = await supabase.from('records').delete().eq('id', id);
  if (error) return res.status(500).json({ error: error.message });
  await refreshAndBroadcast();
  res.json({ ok: true });
});

// ===================== API: 공지사항 =====================
app.get('/api/notices', async (req, res) => {
  const { data } = await supabase.from('notices').select('*').eq('active', true).order('id', { ascending: false });
  res.json(data || []);
});

app.post('/api/notices', requireAdmin, async (req, res) => {
  let { title, content } = req.body;
  if (!title || !content) return res.status(400).json({ error: '제목과 내용을 입력해주세요' });
  title = sanitizeText(title, 60); content = sanitizeText(content, 500);
  if (!title || !content) return res.status(400).json({ error: '제목과 내용을 입력해주세요' });
  const { data, error } = await supabase.from('notices').insert({ title, content, active: true }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  await refreshAndBroadcast('notify', { type: 'notice', message: `📢 새 공지사항: ${title}` });
  res.json({ ok: true, notice: data });
});

app.delete('/api/notices/:id', requireAdmin, async (req, res) => {
  await supabase.from('notices').update({ active: false }).eq('id', req.params.id);
  await refreshAndBroadcast();
  res.json({ ok: true });
});

// ===================== API: 시설 점검 (관리자 전용) =====================
app.post('/api/facility/inspection', requireAdmin, async (req, res) => {
  const { id, inspection, msg } = req.body;
  await supabase.from('facility_status').update({ inspection, inspection_msg: sanitizeText(msg, 100) || '점검 중입니다' }).eq('id', id);
  await refreshAndBroadcast('notify', { type: 'inspection', message: `${inspection ? '🔧 점검 시작' : '✅ 점검 완료'}: ${id}` });
  res.json({ ok: true });
});

// ===================== 서버 시작 =====================
app.listen(PORT, '0.0.0.0', async () => {
  console.log('========================================');
  console.log('  🎮 들락날락 키오스크 서버 v3.2');
  console.log('  광양시청소년문화센터');
  console.log(`  포트: ${PORT}`);
  console.log('  [v3.2] /api/records?date= 엔드포인트 추가 (전체 날짜 조회)');
  console.log('========================================');
  await restoreTimers();
  await ensureStaffStore();
  autoEndTick();
  console.log('  [DB] Supabase 연결 완료');
});
