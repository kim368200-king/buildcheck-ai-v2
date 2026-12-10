// BuildCheck AI 백엔드 — Node 18+, 외부 패키지 없음
// 실행: node server.js  (같은 폴더의 .env 또는 환경변수에서 키를 읽음) → http://localhost:3000
// 폴더 구조: server.js, .env, public/index.html (public이 없으면 같은 폴더의 index.html)
// 응답 계약: GET /api/lookup?q=주소 → { sources:[{id,name,status,count,msg}], note, unified:{...} }
//   status: ok | empty | error | nokey | noop
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

function loadEnv() {
  const f = path.join(__dirname, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const m = t.match(/^([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
}
loadEnv();

const env = (k, d = '') => (process.env[k] || d).trim();
const CFG = {
  port: Number(env('PORT', '3000')),
  kakao: env('KAKAO_REST_KEY'),
  dataGo: env('DATA_GO_KR_KEY'),
  kapt: env('KAPT_KEY'),
  bldLife: env('BLD_LIFE_KEY'),
  opInspect: env('INSPECT_OP', 'getMaintenanceHistory'),
  opElec: env('ENERGY_ELEC_OP', 'getBeElctyUsgInfo'),
  opGas: env('ENERGY_GAS_OP'),                       // 가스 오퍼레이션명 미확인 → 설정 전까지 '설정 필요'
  opPermit: env('PERMIT_REPAIR_OP', 'getApBasisOulnInfo'),
  energyMonths: Math.max(1, Number(env('ENERGY_MONTHS', '12'))),
  rateLimit: Math.max(1, Number(env('RATE_LIMIT_PER_HOUR', '30'))),
};
const BASE = 'https://apis.data.go.kr/1613000';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const S = (id, name, status, count = 0, msg = '') => ({ id, name, status, count, msg });
const pad4 = v => String(v || 0).replace(/\D/g, '').padStart(4, '0');
const num = v => { const n = Number(String(v == null ? '' : v).replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };
const ymdYear = v => { const m = String(v || '').match(/(19|20)\d{2}/); return m ? Number(m[0]) : null; };
function dateYear(obj) {
  for (const [k, v] of Object.entries(obj)) {
    if (/(Day|Dt|Ymd|date)/i.test(k)) { const y = ymdYear(v); if (y) return y; }
  }
  return null;
}
function ymRange(months) {
  const now = new Date();
  const end = new Date(now.getFullYear(), now.getMonth() - 1, 1);       // 지난달까지
  const start = new Date(end.getFullYear(), end.getMonth() - (months - 1), 1);
  const f = d => d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0');
  return { startYm: f(start), endYm: f(end) };
}

// ---------- 공통 HTTP ----------
async function fetchT(url, opts = {}, ms = 8000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctl.signal }); }
  finally { clearTimeout(timer); }
}

// 발급 키가 이미 인코딩돼 있으면 그대로 사용, 아니면 인코딩
function dataQuery(params) {
  const k = CFG.dataGo.includes('%') ? CFG.dataGo : encodeURIComponent(CFG.dataGo);
  const rest = Object.entries(params).filter(([, v]) => v !== '' && v != null)
    .map(([a, b]) => a + '=' + encodeURIComponent(String(b))).join('&');
  return 'serviceKey=' + k + (rest ? '&' + rest : '');
}

function itemsOf(j) {
  const b = j && j.response && j.response.body;
  if (!b || !b.items) return [];
  const it = b.items.item != null ? b.items.item : b.items;
  if (typeof it !== 'object') return [];
  return Array.isArray(it) ? it : [it];
}

// 공공데이터 호출: HTTP·결과코드 오류는 즉시 실패, 빈 응답은 최대 3회 재시도 후 "결과 없음"
async function callData(svc, op, params) {
  const url = BASE + '/' + svc + '/' + op + '?' + dataQuery({ _type: 'json', numOfRows: 100, pageNo: 1, ...params });
  let netErr = '';
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(800 * i);
    let r;
    try { r = await fetchT(url); } catch (e) { netErr = '네트워크 오류'; continue; }
    if (!r.ok) return { error: 'HTTP ' + r.status };
    const text = await r.text();
    let j;
    try { j = JSON.parse(text); } catch (e) { return { error: '응답 형식 오류 (JSON 아님)' }; }
    const h = j.response && j.response.header;
    if (h && h.resultCode != null && String(h.resultCode) !== '00') {
      return { error: (h.resultMsg || '결과 오류') + ' [' + h.resultCode + ']' };
    }
    const items = itemsOf(j);
    if (items.length) return { items };
  }
  return netErr ? { error: netErr + ' (재시도 후 실패)' } : { items: [] };
}

// ---------- 1) 카카오 로컬: 주소 → 법정동코드·좌표 ----------
async function kakaoDoc(ep, q) {
  const r = await fetchT('https://dapi.kakao.com/v2/local/search/' + ep + '.json?query=' + encodeURIComponent(q),
    { headers: { Authorization: 'KakaoAK ' + CFG.kakao } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  return (j.documents || [])[0] || null;
}

async function resolveAddress(q) {
  const NAME = '카카오 로컬 (주소→좌표)';
  if (!CFG.kakao) return { ok: false, s: S('kakao', NAME, 'nokey', 0, 'KAKAO_REST_KEY 미설정') };
  try {
    let doc = await kakaoDoc('address', q), via = '';
    if (!doc) { doc = await kakaoDoc('keyword', q); via = '단지명 검색'; }
    if (!doc) return { ok: false, s: S('kakao', NAME, 'empty', 0, '검색 결과 없음') };
    let a = doc.address || doc.road_address || {};
    if (!a.b_code && doc.address_name) {          // 키워드 결과에는 법정동코드가 없어 지번 주소로 다시 조회
      const d2 = await kakaoDoc('address', doc.address_name);
      if (d2) a = d2.address || d2.road_address || {};
    }
    const road = doc.road_address ? doc.road_address.address_name : (doc.road_address_name || '');
    return {
      ok: true, s: S('kakao', NAME, 'ok', 1, via),
      addr: doc.address_name || '', road, bcode: a.b_code || '',
      bun: a.main_address_no || '', ji: a.sub_address_no || '',
      lat: Number(doc.y), lng: Number(doc.x),
    };
  } catch (e) {
    return { ok: false, s: S('kakao', NAME, 'error', 0, e.message) };
  }
}

// ---------- 2) 건축물대장 표제부 → 건물 요약 (동별 행을 합산) ----------
function summarizeBuilding(items) {
  const yrs = items.map(i => ymdYear(i.useAprDay)).filter(Boolean);
  const first = items[0] || {};
  return {
    name: first.bldNm || '',
    addr: first.newPlatPlc || first.platPlc || '',
    year: yrs.length ? Math.min(...yrs) : null,
    use: first.mainPurpsCdNm || '',
    struct: first.strctCdNm || '',
    floors: Math.max(0, ...items.map(i => num(i.grndFlrCnt))),
    area: items.reduce((s, i) => s + num(i.totArea), 0),
    elevators: items.reduce((s, i) => s + num(i.rideUseElvtCnt), 0),
    hhld: items.reduce((s, i) => s + num(i.hhldCnt), 0),
    parking: items.reduce((s, i) => s + num(i.pkngCnt), 0),
    dongs: items.length,
  };
}

// ---------- 전체 조회 ----------
async function lookup(q) {
  const sources = [];
  const unified = { address: q, jibun: '', lat: null, lng: null, building: null, repairs: [], inspections: [], energy: {} };

  const K = await resolveAddress(q);
  sources.push(K.s);
  if (K.ok) {
    unified.address = K.road || K.addr || q;
    unified.jibun = K.addr;
    unified.lat = K.lat;
    unified.lng = K.lng;
  }
  const P = K.ok && K.bcode ? {
    sigunguCd: K.bcode.slice(0, 5), bjdongCd: K.bcode.slice(5, 10),
    platGbCd: '0', bun: pad4(K.bun), ji: pad4(K.ji),
  } : null;

  // 공통 단계: 키 → 법정동코드 → 오퍼레이션명 → 호출 → 결과 처리
  const step = async (id, name, svc, op, params, onItems) => {
    if (!CFG.dataGo) { sources.push(S(id, name, 'nokey', 0, 'DATA_GO_KR_KEY 미설정')); return; }
    if (!params) { sources.push(S(id, name, 'empty', 0, '법정동코드 없음 (주소 조회 필요)')); return; }
    if (!op) { sources.push(S(id, name, 'noop', 0, '오퍼레이션명 미설정 (.env 확인)')); return; }
    const r = await callData(svc, op, params);
    if (r.error) { sources.push(S(id, name, 'error', 0, r.error)); return; }
    if (!r.items.length) { sources.push(S(id, name, 'empty', 0, '결과 없음')); return; }
    onItems(r.items);
    sources.push(S(id, name, 'ok', r.items.length));
  };

  await step('bld', '건축물대장 표제부 (건축HUB)', 'BldRgstHubService', 'getBrTitleInfo', P,
    it => { unified.building = summarizeBuilding(it); });

  await step('permit', '인허가 기본개요 · 대수선 허가', 'ArchPmsHubService', CFG.opPermit, P,
    it => {
      unified.repairs = it.filter(i => JSON.stringify(i).includes('대수선')).map(i => ({
        year: dateYear(i), title: (i.bldNm || i.mainPurpsCdNm || '건축물') + ' 대수선 허가', src: '인허가 기본개요',
      }));
    });

  await step('insp', '정기점검 이력 (건축HUB)', 'MtnChkHubService', CFG.opInspect, { ...P, returnType: 'json' },
    it => {
      unified.inspections = it.map(i => ({
        year: dateYear(i), title: i.mtnChkNm || i.chkNm || '정기점검', result: i.chkRsltCn || i.rsltCn || '',
      }));
    });

  const ym = ymRange(CFG.energyMonths);
  await step('elec', '에너지 사용량 (전기)', 'BldEngyHubService', CFG.opElec, { ...P, ...ym },
    it => { unified.energy.elec = { months: it.length, ...ym }; });

  await step('gas', '에너지 사용량 (가스)', 'BldEngyHubService', CFG.opGas, { ...P, ...ym },
    it => { unified.energy.gas = { months: it.length, ...ym }; });

  // K-APT·건축물생애이력: 명세 확인 전이라 키 유무만 표시
  sources.push(CFG.kapt
    ? S('kapt', 'K-APT 수선·공사 이력', 'noop', 0, '어댑터 미구현 (명세 확인 후 연결)')
    : S('kapt', 'K-APT 수선·공사 이력', 'nokey', 0, 'KAPT_KEY 미설정'));
  sources.push(CFG.bldLife
    ? S('life', '건축물생애이력 (수선·공사)', 'noop', 0, '어댑터 미구현 (명세 확인 후 연결)')
    : S('life', '건축물생애이력 (수선·공사)', 'nokey', 0, 'BLD_LIFE_KEY 미설정'));

  return {
    sources,
    note: '빈 응답은 최대 3회 재시도 후 “결과 없음”으로 표시합니다. 키가 없는 소스는 건너뜁니다. 조회 한도: IP당 시간당 ' + CFG.rateLimit + '회.',
    unified,
  };
}

// ---------- IP당 시간당 호출 제한 ----------
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 3600000);
  const over = arr.length >= CFG.rateLimit;
  if (!over) arr.push(now);
  hits.set(ip, arr);
  return over;
}

// ---------- HTTP 서버 ----------
const PUBLIC = fs.existsSync(path.join(__dirname, 'public', 'index.html')) ? path.join(__dirname, 'public') : __dirname;
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };

function send(res, code, type, body) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}
const sendJson = (res, code, obj) => send(res, code, 'application/json; charset=utf-8', JSON.stringify(obj));

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true, time: new Date().toISOString(),
        keys: { dataGo: !!CFG.dataGo, kakao: !!CFG.kakao, kapt: !!CFG.kapt, bldLife: !!CFG.bldLife },
        ops: { permit: CFG.opPermit, inspect: CFG.opInspect, elec: CFG.opElec, gas: CFG.opGas || '(미설정)' },
        rateLimitPerHour: CFG.rateLimit,
      });
    }

    if (url.pathname === '/api/lookup') {
      const q = (url.searchParams.get('q') || '').trim();
      if (!q) return sendJson(res, 400, { error: 'q 파라미터가 필요합니다.' });
      if (q.length > 100) return sendJson(res, 400, { error: '주소가 너무 깁니다.' });
      const ip = req.socket.remoteAddress || 'unknown';
      if (limited(ip)) return sendJson(res, 429, { error: '시간당 조회 한도(' + CFG.rateLimit + '회)를 넘었습니다. 잠시 후 다시 시도하세요.' });
      return sendJson(res, 200, await lookup(q));
    }

    // 정적 파일: 허용한 확장자만 (server.js, .env 등은 제공하지 않음)
    const rel = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
    const file = path.normalize(path.join(PUBLIC, rel));
    const ext = path.extname(file).toLowerCase();
    if (!file.startsWith(PUBLIC + path.sep) || !TYPES[ext] || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      return send(res, 404, 'text/plain; charset=utf-8', 'Not Found');
    }
    return send(res, 200, TYPES[ext], fs.readFileSync(file));
  } catch (e) {
    return sendJson(res, 500, { error: '서버 오류: ' + e.message });
  }
});

server.listen(CFG.port, '0.0.0.0', () => {
  console.log('BuildCheck AI 실행: 포트 ' + CFG.port + ' (0.0.0.0)');
  console.log('키 설정 — 공공데이터: ' + (CFG.dataGo ? '있음' : '없음') + ', 카카오: ' + (CFG.kakao ? '있음' : '없음'));
});
