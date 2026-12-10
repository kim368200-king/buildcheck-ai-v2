// BuildCheck AI 서버 - 매탄동 집 매입 검토 (Node 18+, 외부 패키지 없음)
// 실행: node server.js  -> http://localhost:3000
// 제공: /  (public/index.html), /api/health, /api/lookup?q=주소
// 키는 .env 또는 Render 환경변수에만 둔다. K-APT는 사용하지 않는다.
const http = require('http');
const fs = require('fs');
const path = require('path');

function loadEnv() {
  const f = path.join(__dirname, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf-8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
loadEnv();

const CFG = {
  port: Number(process.env.PORT) || 3000,
  dataGo: process.env.DATA_GO_KR_KEY || '',
  kakao: process.env.KAKAO_REST_KEY || '',
  perHour: Number(process.env.RATE_LIMIT_PER_HOUR) || 30,
};
const URL_BR = 'https://apis.data.go.kr/1613000/BldRgstHubService/getBrTitleInfo';
const URL_ADDR = 'https://dapi.kakao.com/v2/local/search/address.json';
const URL_KW = 'https://dapi.kakao.com/v2/local/search/keyword.json';
const TIMEOUT_MS = 8000;

// IP별 시간당 호출 제한 (메모리 기준)
const hits = new Map();
function overLimit(ip) {
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || now > h.reset) { hits.set(ip, { n: 1, reset: now + 3600 * 1000 }); return false; }
  h.n += 1;
  return h.n > CFG.perHour;
}

function send(res, code, body, type) {
  const out = (Buffer.isBuffer(body) || typeof body === 'string') ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(out);
}

async function getText(url, headers) {
  const r = await fetch(url, { headers: headers || {}, signal: AbortSignal.timeout(TIMEOUT_MS) });
  return { ok: r.ok, status: r.status, text: await r.text() };
}
function parseJson(text) { try { return JSON.parse(text); } catch (e) { return null; } }
const pad = (v, n) => String(v || 0).replace(/\D/g, '').padStart(n, '0');
const toNum = v => Number(String(v == null ? '' : v).replace(/,/g, '')) || 0;
// 포털이 준 키가 이미 인코딩된 형태(%가 있음)면 그대로, 아니면 인코딩
const serviceKey = k => (k.indexOf('%') >= 0 ? k : encodeURIComponent(k));

// 1) 카카오 로컬: 주소 -> 법정동코드, 번지, 좌표
async function kakaoAddress(q) {
  if (!CFG.kakao) return { status: 'nokey', msg: 'KAKAO_REST_KEY 미설정' };
  const H = { Authorization: 'KakaoAK ' + CFG.kakao };
  const call = async (url) => {
    const r = await getText(url, H);
    if (!r.ok) return { err: 'HTTP ' + r.status };
    const j = parseJson(r.text);
    return j ? { j: j } : { err: '응답 파싱 실패' };
  };
  const a = await call(URL_ADDR + '?query=' + encodeURIComponent(q));
  if (a.err) return { status: 'error', msg: '카카오 주소 ' + a.err };
  let d = (a.j.documents || [])[0];
  if (!d) {
    // 단지명 검색 -> 지번 주소로 다시 변환
    const k = await call(URL_KW + '?query=' + encodeURIComponent(q));
    if (k.err) return { status: 'error', msg: '카카오 키워드 ' + k.err };
    const p = (k.j.documents || [])[0];
    if (!p) return { status: 'empty', msg: '주소를 찾지 못했습니다' };
    const b = await call(URL_ADDR + '?query=' + encodeURIComponent(p.address_name));
    d = b.j && (b.j.documents || [])[0];
    if (!d) return { status: 'empty', msg: '지번 주소로 변환하지 못했습니다' };
  }
  const ad = d.address || {};
  return {
    status: 'ok', msg: '',
    road: (d.road_address && d.road_address.address_name) || '',
    jibun: d.address_name || '',
    bcode: ad.b_code || '', main: ad.main_address_no || '', sub: ad.sub_address_no || '',
    lng: Number(d.x), lat: Number(d.y),
  };
}

// 2) 건축HUB 건축물대장 표제부
async function buildingRegister(k) {
  if (!CFG.dataGo) return { status: 'nokey', msg: 'DATA_GO_KR_KEY 미설정' };
  if (!k.bcode || !k.main) return { status: 'empty', msg: '법정동코드 또는 번지 없음' };
  const qs = 'serviceKey=' + serviceKey(CFG.dataGo)
    + '&sigunguCd=' + k.bcode.slice(0, 5) + '&bjdongCd=' + k.bcode.slice(5, 10)
    + '&platGbCd=0&bun=' + pad(k.main, 4) + '&ji=' + pad(k.sub, 4)
    + '&_type=json&numOfRows=50&pageNo=1';
  let items = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await getText(URL_BR + '?' + qs);
    if (!r.ok) return { status: 'error', msg: 'HTTP ' + r.status };
    const j = parseJson(r.text);
    if (!j) return { status: 'error', msg: 'JSON이 아닌 응답(인증키·요청주소 확인): ' + r.text.slice(0, 60).replace(/\s+/g, ' ') };
    const head = (j.response && j.response.header) || {};
    if (head.resultCode && head.resultCode !== '00') return { status: 'error', msg: head.resultCode + ' ' + (head.resultMsg || '') };
    const it = j.response && j.response.body && j.response.body.items && j.response.body.items.item;
    items = it ? (Array.isArray(it) ? it : [it]) : [];
    if (items.length) break;
    await new Promise(res => setTimeout(res, 600)); // 빈 응답은 잠시 뒤 재시도
  }
  if (!items.length) return { status: 'empty', msg: '건축물대장 결과 없음 (재시도 후에도 비어 있음)' };
  const f = items[0];
  const sum = key => items.reduce((s, x) => s + toNum(x[key]), 0);
  return {
    status: 'ok', msg: '',
    building: {
      name: f.bldNm || '', addr: f.newPlatPlc || f.platPlc || '', useAprDay: f.useAprDay || '',
      mainPurps: f.mainPurpsCdNm || '', struct: f.strctCdNm || '', floors: f.grndFlrCnt || '',
      totArea: Math.round(sum('totArea') * 100) / 100, hhld: sum('hhldCnt'),
      pkng: sum('pkngCnt'), elevators: sum('rideUseElvtCnt'), dongs: items.length,
    },
  };
}

async function lookup(q) {
  const sources = [];
  const k = await kakaoAddress(q);
  sources.push({ id: 'kakao', name: '카카오 로컬 (주소·좌표)', status: k.status, count: k.status === 'ok' ? 1 : 0, msg: k.msg || '' });
  if (k.status !== 'ok') return { q: q, ok: false, sources: sources, address: null, building: null };
  const b = await buildingRegister(k);
  sources.push({ id: 'br', name: '건축HUB 건축물대장 표제부', status: b.status, count: b.building ? b.building.dongs : 0, msg: b.msg || '' });
  return {
    q: q, ok: true,
    address: { road: k.road, jibun: k.jibun, bcode: k.bcode, lat: k.lat, lng: k.lng },
    sources: sources, building: b.building || null,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/health') {
    return send(res, 200, { ok: true, dataGo: !!CFG.dataGo, kakao: !!CFG.kakao, time: new Date().toISOString() });
  }
  if (url.pathname === '/api/lookup') {
    const q = (url.searchParams.get('q') || '').trim();
    if (q.length < 2) return send(res, 400, { ok: false, msg: '검색어를 2자 이상 입력하세요' });
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (overLimit(ip)) return send(res, 429, { ok: false, msg: '시간당 호출 한도를 넘었습니다. 잠시 후 다시 시도하세요.' });
    try { return send(res, 200, await lookup(q)); }
    catch (e) { return send(res, 500, { ok: false, msg: '서버 오류: ' + e.message }); }
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const f = path.join(__dirname, 'public', 'index.html');
    if (fs.existsSync(f)) return send(res, 200, fs.readFileSync(f), 'text/html; charset=utf-8');
  }
  return send(res, 404, { ok: false, msg: 'not found' });
});

server.listen(CFG.port, '0.0.0.0', () => {
  console.log('BuildCheck AI 실행: 포트 ' + CFG.port);
});
