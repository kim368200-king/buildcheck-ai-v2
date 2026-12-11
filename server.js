"use strict";
// BuildCheck AI - 매탄동 집 매입 검토 서버 (외부 패키지 없음, Node 18+)
const http = require("http");
const fs = require("fs");
const path = require("path");

(function loadEnv() {
  const p = path.join(__dirname, ".env");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
})();

const CFG = {
  port: Number(process.env.PORT) || 3000,
  dataGo: process.env.DATA_GO_KR_KEY || "",   // 공공데이터포털 "디코딩" 인증키
  kakao: process.env.KAKAO_REST_KEY || "",    // 카카오 디벨로퍼스 REST API 키
  rateLimit: Number(process.env.RATE_LIMIT_PER_HOUR) || 30,
};

const geoCache = new Map();   // "이름|주소" -> {x,y,via} | null
const hits = new Map();       // IP -> [요청 시각]
const PUB = path.join(__dirname, "public");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml" };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function limited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 3600e3);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > CFG.rateLimit;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = "";
    req.on("data", (c) => { d += c; if (d.length > 100000) { req.destroy(); reject(new Error("요청이 너무 큼")); } });
    req.on("end", () => { try { resolve(JSON.parse(d || "{}")); } catch (e) { reject(new Error("JSON 오류")); } });
  });
}

async function getJson(url, headers) {
  const r = await fetch(url, { headers: headers || {} });
  const t = await r.text();
  if (!r.ok) throw new Error("HTTP " + r.status + (r.status === 401 ? " (인증키 확인)" : ""));
  try { return JSON.parse(t); } catch (e) {
    const m = t.match(/<returnAuthMsg>([^<]+)|<errMsg>([^<]+)|<resultMsg>([^<]+)/);
    throw new Error(m ? (m[1] || m[2] || m[3]) : "응답 형식 오류");
  }
}

// ---------- 카카오 로컬 ----------
async function kakaoSearch(kind, query) {
  const base = kind === "address"
    ? "https://dapi.kakao.com/v2/local/search/address.json"
    : "https://dapi.kakao.com/v2/local/search/keyword.json";
  const j = await getJson(base + "?size=5&query=" + encodeURIComponent(query), { Authorization: "KakaoAK " + CFG.kakao });
  return j.documents || [];
}

async function geocodeOne(name, addr) {
  try {
    if (addr) {
      const d = await kakaoSearch("address", addr);
      if (d[0]) return { x: +d[0].x, y: +d[0].y, via: "address" };
    }
    const d = await kakaoSearch("keyword", "수원 영통구 " + name);
    const hit = d.find((x) => /매탄동/.test(x.address_name || "")) || d[0];
    if (hit) return { x: +hit.x, y: +hit.y, via: "keyword" };
  } catch (e) {
    console.error("지오코딩 실패:", name, e.message);
  }
  return null;
}

async function geoBatch(items) {
  const results = {};
  if (!CFG.kakao) return { results, note: "KAKAO_REST_KEY 미설정: 좌표를 가져오지 못했습니다" };
  for (const it of items.slice(0, 40)) {
    const id = String(it.id || "");
    const name = String(it.name || "").slice(0, 40);
    const addr = String(it.addr || "").slice(0, 120);
    const key = name + "|" + addr;
    if (!geoCache.has(key)) { geoCache.set(key, await geocodeOne(name, addr)); await sleep(120); }
    const g = geoCache.get(key);
    if (g) results[id] = g;
  }
  return { results, note: "" };
}

// ---------- 건축HUB 건축물대장 (표제부) ----------
async function bldTitle(bcode, bun, ji) {
  const qs = new URLSearchParams({
    serviceKey: CFG.dataGo,
    sigunguCd: bcode.slice(0, 5),
    bjdongCd: bcode.slice(5),
    platGbCd: "0",
    bun: String(bun).padStart(4, "0"),
    ji: String(ji || "0").padStart(4, "0"),
    _type: "json",
    numOfRows: "10",
    pageNo: "1",
  });
  const j = await getJson("https://apis.data.go.kr/1613000/BldRgstHubService/getBrTitleInfo?" + qs.toString());
  const h = j.response && j.response.header;
  if (h && h.resultCode !== "00") throw new Error(h.resultMsg || "결과 코드 " + h.resultCode);
  let it = (j.response && j.response.body && j.response.body.items && j.response.body.items.item) || [];
  if (!Array.isArray(it)) it = [it];
  return it;
}

function summarize(items) {
  const f = items[0];
  const sum = (k) => items.reduce((s, x) => s + (Number(x[k]) || 0), 0);
  return {
    name: f.bldNm || "(건축물명 없음)",
    addr: f.newPlatPlc || f.platPlc || "",
    year: (f.useAprDay || "").slice(0, 4) || null,
    use: f.mainPurpsCdNm || "",
    struct: f.strctCdNm || "",
    floors: f.grndFlrCnt || null,
    area: Math.round(sum("totArea") * 100) / 100,
    elevators: sum("rideUseElvtCnt"),
    households: sum("hhldCnt"),
    parking: sum("pkngCnt"),
    dongs: items.length,
  };
}

async function lookup(q) {
  const sources = [];
  const st = (id, name, status, count, msg) => sources.push({ id, name, status, count: count || 0, msg: msg || "" });
  const out = { sources, unified: null, query: q };
  if (!q.trim()) { st("input", "입력", "empty", 0, "주소를 입력하세요"); return out; }
  if (!CFG.kakao) { st("kakao", "카카오 주소 검색", "nokey", 0, "KAKAO_REST_KEY 미설정"); return out; }

  let docs = [];
  try { docs = await kakaoSearch("address", q); }
  catch (e) { st("kakao", "카카오 주소 검색", "error", 0, e.message); return out; }
  if (!docs.length) { try { docs = await kakaoSearch("keyword", q); } catch (e) { /* 아래에서 처리 */ } }
  if (!docs.length) { st("kakao", "카카오 주소 검색", "empty", 0, "주소를 찾지 못했습니다"); return out; }
  st("kakao", "카카오 주소 검색", "ok", docs.length);

  const d = docs[0];
  const a = d.address || {};
  if (!CFG.dataGo) { st("bld", "건축HUB 건축물대장", "nokey", 0, "DATA_GO_KR_KEY 미설정"); return out; }
  if (!a.b_code || !a.main_address_no) {
    st("bld", "건축HUB 건축물대장", "empty", 0, "지번 주소가 필요합니다 (도로명만으로는 조회 불가)");
    return out;
  }
  try {
    const items = await bldTitle(a.b_code, a.main_address_no, a.sub_address_no || "0");
    if (!items.length) { st("bld", "건축HUB 건축물대장", "empty", 0, "결과 없음"); return out; }
    st("bld", "건축HUB 건축물대장", "ok", items.length);
    out.unified = { address: d.address_name, building: summarize(items) };
  } catch (e) {
    st("bld", "건축HUB 건축물대장", "error", 0, e.message);
  }
  return out;
}

// ---------- 라우팅 ----------
function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p === "/") p = "/index.html";
  const f = path.normalize(path.join(PUB, p));
  if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
    res.writeHead(404); return res.end("Not found");
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  try {
    if (u.pathname === "/api/health") {
      return json(res, 200, { ok: true, dataGo: !!CFG.dataGo, kakao: !!CFG.kakao, rateLimitPerHour: CFG.rateLimit });
    }
    if (u.pathname === "/api/lookup") {
      if (limited(ip)) return json(res, 429, { error: "요청 한도 초과 (시간당 " + CFG.rateLimit + "회)" });
      return json(res, 200, await lookup(u.searchParams.get("q") || ""));
    }
    if (u.pathname === "/api/geo" && req.method === "POST") {
      if (limited(ip)) return json(res, 429, { error: "요청 한도 초과" });
      const b = await readBody(req);
      return json(res, 200, await geoBatch(Array.isArray(b.items) ? b.items : []));
    }
    if (u.pathname.startsWith("/api/")) return json(res, 404, { error: "없는 API" });
    return serveStatic(req, res);
  } catch (e) {
    console.error("요청 오류:", e.message);
    return json(res, 500, { error: "서버 오류" });
  }
});

server.listen(CFG.port, "0.0.0.0", () => {
  console.log("BuildCheck AI 실행: 포트 " + CFG.port + " (dataGo=" + !!CFG.dataGo + ", kakao=" + !!CFG.kakao + ")");
});
