// Search Việc — hàm API chạy trên Vercel (Edge Function). Giao diện là file /index.html.
// /api/health   kiểm tra
// /api/search   ?src=vnw|topcv|careerviet|careerlink|jobsgo|vieclam24h|topdev|linkedin&q=&loc=&exp=&type=&days=&page=
// /api/scan     ?url=   đọc một tin từ link
// /api/jobs     ?q=   tin đã lưu trong D1     /api/status   trạng thái từng nguồn
// /api/ai       POST {prompt, json}   cần biến môi trường LLM_BASE_URL, LLM_API_KEY, LLM_MODEL
// D1 (tuỳ chọn): CF_ACCOUNT_ID, CF_API_TOKEN (quyền D1 Edit), D1_DATABASE_ID
// Cố định vùng chạy ở Washington (iad1): đã thử thật, VietnamWorks/CareerViet/CareerLink trả dữ liệu cho bot xưng tên từ vùng này.
export const config = { runtime: 'edge', regions: ['iad1'] };
const BOT = 'SearchViecBot';
const UA = 'Mozilla/5.0 (compatible; SearchViecBot/1.1; +https://github.com/duynt78/searchviec)';
const TIMEOUT_MS = 12000;
const REGION = () => (typeof process !== 'undefined' && process.env && process.env.VERCEL_REGION) || '';
// Ghi mỗi lượt đọc nguồn vào nhật ký của nền tảng (Vercel Logs / Cloudflare Logs), tách riêng khỏi D1.
// Nơi máy chủ đang chạy: Cloudflare (mã trung tâm dữ liệu, ví dụ SGN = TP.HCM, HAN = Hà Nội), Vercel (vùng) hoặc máy tính của bạn.
let SERVER = '';
function serverOf(req, env) {
  const cf = req && req.cf; if (cf && cf.colo) return 'cloudflare:' + cf.colo;
  const r = REGION(); if (r) return 'vercel:' + r;
  const s = (env && env.SEARCHVIEC_SERVER) || (typeof process !== 'undefined' && process.env && process.env.SEARCHVIEC_SERVER);
  return s ? 'local:' + s : 'khac';
}
function logRun(rec, q) { try { const line = JSON.stringify({ evt: 'source_run', ...rec, q: String(q || '').slice(0, 60), items: undefined }); (rec.status === 'error' ? console.error : console.log)(line); } catch {} }

const json = (o, status = 200, h = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-store', ...h } });

// Trả về Response cho /api/*, hoặc null nếu không phải đường dẫn API.
async function handleApi(req, env, ctx) {
  const u = new URL(req.url);
  if (!u.pathname.startsWith('/api')) return null;
  if (req.method === 'OPTIONS') return new Response(null, { headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST', 'access-control-allow-headers': 'content-type' } });
  const op = (u.pathname.match(/^\/api\/([a-z]+)/) || [])[1] || u.searchParams.get('op') || '';
  env = env || {};
  SERVER = serverOf(req, env);
  ctx = ctx && ctx.waitUntil ? ctx : null;
  try {
    if (op === 'health') return await health(env);
    if (op === 'search') return await search(u, env, ctx);
    if (op === 'jobs') return await storedJobs(u, env);
    if (op === 'status') return await status(env);
    if (op === 'scan') return await scan(u);
    if (op === 'ai' && req.method === 'POST') return await ai(req, env);
    return json({ error: 'Không có đường dẫn này' }, 404);
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 500);
  }
}

/* ======================= tiện ích ======================= */
class SrcError extends Error {
  constructor(type, message, http = null) { super(message); this.type = type; this.http = http; }
}
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…' };
const decode = (s) => String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => { try { return e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e.toLowerCase()] ?? m; } catch { return m; } });
const strip = (h) => decode(String(h || '').replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|li|div|h\d|tr|section|article)>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t\r\f\v]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
const txt = (h) => strip(h).replace(/\s+/g, ' ').trim();
const uniq = (a) => [...new Set(a.filter(Boolean))];
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');
const slug = (s) => norm(s).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const abs = (u, base) => { if (!u) return ''; try { return new URL(decode(u), base).href; } catch { return ''; } };
const words = (q) => norm(q).split(/[^a-z0-9+#.]+/).filter((w) => w.length > 1);
const attr = (tag, name) => { const m = String(tag).match(new RegExp(name + '\\s*=\\s*"([^"]*)"|' + name + "\\s*=\\s*'([^']*)'", 'i')); return m ? decode(m[1] ?? m[2]).trim() : ''; };
function hashId(s) { let h = 0x811c9dc5; for (const c of String(s)) { h ^= c.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16).padStart(8, '0'); }
function iso(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'object' && !(v instanceof Date)) v = v.datetime || v.date || v.value || '';
  if (v instanceof Date) return isNaN(v) ? null : v.toISOString();
  if (typeof v === 'number' || /^\d{9,13}$/.test(String(v))) { const n = +v; const d = new Date(n < 1e12 ? n * 1000 : n); return isNaN(d) ? null : d.toISOString(); }
  const s = String(v).trim();
  const m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?:[ T](\d{1,2}):(\d{2}))?/); // dd-mm-yyyy (giờ Việt Nam)
  if (m) { const d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1], +(m[4] || 0) - 7, +(m[5] || 0))); return isNaN(d) ? null : d.toISOString(); }
  const d = new Date(s.replace(' ', 'T'));
  return isNaN(d) ? null : d.toISOString();
}
const httpMsg = (s) => ({ 401: 'Cần xác thực (401)', 403: 'Trang từ chối truy cập (403)', 404: 'Không tìm thấy trang (404)', 407: 'Cần xác thực proxy (407)', 429: 'Bị giới hạn lượt gọi (429)' }[s] || 'Trang trả về lỗi ' + s);
const errType = (s) => (s === 401 || s === 403 || s === 407 ? 'auth' : s === 429 ? 'rate_limit' : 'api');

async function fetchT(url, opt = {}, ms = TIMEOUT_MS) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...opt, signal: ac.signal, redirect: 'follow', headers: { 'user-agent': UA, 'accept-language': 'vi-VN,vi;q=0.9,en;q=0.8', ...(opt.headers || {}) } });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new SrcError('timeout', `Quá ${ms / 1000} giây không phản hồi`);
    throw new SrcError('api', 'Lỗi mạng: ' + ((e && e.message) || e));
  } finally { clearTimeout(t); }
}

/* ======================= robots.txt ======================= */
const ROBOTS = new Map();
function parseRobots(text) {
  const groups = []; let cur = null, lastWasAgent = false;
  for (let line of String(text).split(/\r?\n/)) {
    line = line.replace(/#.*/, '').trim(); if (!line) continue;
    const i = line.indexOf(':'); if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase(), v = line.slice(i + 1).trim();
    if (k === 'user-agent') { if (!cur || !lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); } cur.agents.push(v.toLowerCase()); lastWasAgent = true; continue; }
    lastWasAgent = false;
    if (!cur) continue;
    if ((k === 'allow' || k === 'disallow') && v) cur.rules.push({ allow: k === 'allow', path: v });
  }
  const mine = groups.filter((g) => g.agents.some((a) => a && a !== '*' && BOT.toLowerCase().includes(a)));
  const use = mine.length ? mine : groups.filter((g) => g.agents.includes('*'));
  return { rules: use.flatMap((g) => g.rules), groups: groups.length };
}
function robotsAllows(rules, path) {
  let best = null;
  for (const r of rules) {
    let p = r.path; if (p[0] !== '/' && p[0] !== '*') p = '/' + p;
    const end = p.endsWith('$'); if (end) p = p.slice(0, -1);
    const re = new RegExp('^' + p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + (end ? '$' : ''));
    if (re.test(path)) { const len = r.path.length; if (!best || len > best.len || (len === best.len && r.allow)) best = { len, allow: r.allow, path: r.path }; }
  }
  return best ? best : { allow: true };
}
async function assertAllowed(url) {
  const u = new URL(url);
  let ent = ROBOTS.get(u.origin);
  if (!ent || Date.now() - ent.at > (ent.blockAll ? 5 * 60e3 : 6 * 3600e3)) {
    let rules = [], blockAll = false, blockType = '', note = '', http = null;
    try {
      const r = await fetchT(u.origin + '/robots.txt', { headers: { accept: 'text/plain,*/*' } }, 6000);
      const ct = r.headers.get('content-type') || '';
      if (r.ok && !/html/i.test(ct)) rules = parseRobots(await r.text()).rules;
      else if (r.status >= 500) {
        // Theo chuẩn robots (RFC 9309): robots.txt lỗi 5xx thì tạm dừng đọc trang đó.
        const body = await r.text().catch(() => '');
        const challenge = /just a moment|cf-chl|attention required|captcha|challenge|access denied/i.test(body);
        blockAll = true; http = r.status; blockType = challenge ? 'auth' : 'api';
        note = challenge ? `trang đang chặn máy chủ này (robots.txt trả ${r.status})` : `robots.txt lỗi ${r.status}`;
      } else note = r.ok ? 'robots.txt không phải văn bản' : 'không có robots.txt (' + r.status + ')'; // 4xx: được đọc, theo RFC 9309
    } catch (e) { blockAll = true; blockType = e.type === 'timeout' ? 'timeout' : 'api'; note = 'không đọc được robots.txt'; }
    ent = { at: Date.now(), rules, blockAll, blockType, note, http };
    ROBOTS.set(u.origin, ent);
  }
  if (ent.blockAll) throw new SrcError(ent.blockType || 'api', `Tạm dừng vì ${ent.note} (${u.host})`, ent.http);
  const v = robotsAllows(ent.rules, u.pathname + u.search);
  if (!v.allow) throw new SrcError('not_allowed', `robots.txt của ${u.host} không cho đọc ${v.path}`);
}
async function getOk(url, opt = {}, { robots = true, ms = TIMEOUT_MS } = {}) {
  if (robots) await assertAllowed(url);
  const r = await fetchT(url, opt, ms);
  if (!r.ok) throw new SrcError(errType(r.status), httpMsg(r.status), r.status);
  return r;
}
async function getJson(url, opt, o) {
  const r = await getOk(url, { ...opt, headers: { accept: 'application/json', ...((opt && opt.headers) || {}) } }, o);
  try { return await r.json(); } catch { throw new SrcError('api', 'Phản hồi không phải JSON'); }
}

/* ======================= lương ======================= */
function parseSalary(text) {
  const s = norm(text || '');
  if (!s || /thuong luong|thoa thuan|negotiable|canh tranh|competitive/.test(s)) return null;
  const nums = (s.match(/\d[\d.,]*/g) || []).map((n) => (/^\d{1,3}([.,]\d{3})+$/.test(n) ? +n.replace(/[.,]/g, '') : +n.replace(',', '.'))).filter((n) => n > 0);
  if (!nums.length) return null;
  const currency = /\$|usd/.test(s) ? 'USD' : 'VND';
  const period = /hour|\/h\b|gio\b/.test(s) ? 'hour' : /year|annual|\/yr|yearly|\/nam\b|per annum/.test(s) || (currency === 'USD' && /\dk\b/.test(s)) ? 'year' : 'month';
  let min = nums[0], max = nums[nums.length - 1];
  if (/^(luong:\s*)?(toi|up to|upto|den|duoi)\b/.test(s.trim())) min = null;
  if (/^(luong:\s*)?(tren|tu|from|over)\b/.test(s.trim()) && nums.length === 1) max = null;
  const mult = currency === 'VND' ? (/trieu|\btr\b|million/.test(s) || nums[0] < 1000 ? 1e6 : 1) : /\dk\b/.test(s) && nums[0] < 1000 ? 1000 : 1;
  return { min: min == null ? null : Math.round(min * mult), max: max == null ? null : Math.round(max * mult), currency, period };
}

/* ======================= Normalize + Deduplicate ======================= */
// Cấu trúc JSON chung cho mọi nguồn.
function normalize(source_id, x, now) {
  const url = abs(x.url, x.base || 'https://example.com/').replace(/#.*$/, '');
  const title = txt(x.title || '').slice(0, 250);
  if (!title || !/^https:\/\//.test(url)) return null;
  const external_id = String(x.external_id ?? '').trim() || hashId(url);
  const sal = x.salary_min != null || x.salary_max != null ? { min: x.salary_min ?? null, max: x.salary_max ?? null, currency: x.salary_currency || 'USD', period: x.salary_period || 'month' } : parseSalary(x.salary_text);
  return {
    source_id, external_id,
    title,
    company: txt(x.company || '').slice(0, 200),
    location: txt(x.location || '').slice(0, 200),
    salary_text: txt(x.salary_text || '').slice(0, 120),
    salary_min: sal ? sal.min : null, salary_max: sal ? sal.max : null,
    salary_currency: sal ? sal.currency : null, salary_period: sal ? sal.period : null,
    posted_at: iso(x.posted_at), deadline_at: iso(x.deadline_at),
    url,
    tags: uniq((x.tags || []).map((t) => txt(typeof t === 'string' ? t : (t && (t.name || t.skillName)) || ''))).slice(0, 10),
    level: txt(x.level || '').slice(0, 120),
    employment_type: txt(x.employment_type || '').slice(0, 80),
    remote: !!x.remote,
    description: txt(x.description || '').slice(0, 1200),
    fetched_at: now,
  };
}
function dedupe(items) {
  const seen = new Map();
  for (const it of items) { if (!it) continue; const k = it.source_id + '\u0000' + it.external_id; if (!seen.has(k)) seen.set(k, it); }
  return [...seen.values()];
}

/* ======================= đọc trang HTML công khai ======================= */
const PROVINCES = ['ha noi', 'ho chi minh', 'tp.hcm', 'tp hcm', 'hcm', 'da nang', 'hai phong', 'can tho', 'binh duong', 'dong nai', 'bac ninh', 'hung yen', 'hai duong', 'vinh phuc', 'quang ninh', 'thai nguyen', 'bac giang', 'long an', 'ba ria', 'vung tau', 'khanh hoa', 'nha trang', 'thua thien hue', 'hue', 'nghe an', 'thanh hoa', 'quang nam', 'quang ngai', 'binh dinh', 'gia lai', 'dak lak', 'lam dong', 'an giang', 'kien giang', 'tay ninh', 'tien giang', 'ben tre', 'vinh long', 'ha nam', 'nam dinh', 'ninh binh', 'thai binh', 'phu tho', 'lao cai', 'quang binh', 'quang tri', 'ha tinh', 'binh thuan', 'ninh thuan', 'phu yen', 'kon tum', 'dak nong', 'binh phuoc', 'dong thap', 'tra vinh', 'soc trang', 'bac lieu', 'ca mau', 'hau giang', 'son la', 'dien bien', 'lai chau', 'yen bai', 'tuyen quang', 'ha giang', 'cao bang', 'bac kan', 'lang son', 'hoa binh', 'toan quoc', 'nhat ban', 'remote', 'nuoc ngoai'];
// Chữ của một thẻ tin, mỗi khối (div, p, li, a, label…) một dòng; chữ in đậm, span vẫn nằm cùng dòng.
const lineText = (h) => decode(String(h || '').replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ').replace(/<\/?(div|p|li|ul|ol|h\d|tr|td|th|section|article|header|footer|label|time|a|br|dd|dt|button)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ')).split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
const SAL_RE = /(trieu|\btr\b|usd|\$|vnd|thoa thuan|thuong luong|canh tranh|negotiable|luong)/;
const PROV_RE = new RegExp('(^|[^a-z])(' + PROVINCES.map((p) => p.replace(/[.]/g, '\\.')).join('|') + ')([^a-z]|$)');
const isPlace = (l) => PROV_RE.test(l);
function dateFrom(line, re) {
  const m = line.match(re); if (!m) return null;
  return iso(`${m[1]}-${m[2]}-${m[3]}`);
}
function relDate(nl, now) {
  let m;
  if ((m = nl.match(/(\d+)\s*(gio|phut)\s*truoc/))) return new Date(now - (m[2] === 'gio' ? +m[1] * 3600e3 : +m[1] * 60e3)).toISOString();
  if (/(mot|1)\s*ngay\s*truoc|hom qua/.test(nl)) return new Date(now - 864e5).toISOString();
  if ((m = nl.match(/(\d+)\s*ngay\s*truoc/))) return new Date(now - +m[1] * 864e5).toISOString();
  if (/hom nay|vua xong|moi dang/.test(nl)) return new Date(now).toISOString();
  return null;
}
// Bộ đọc chung: tìm các link tin (theo mẫu URL của từng trang), cắt đoạn HTML của từng thẻ tin, rồi đọc chữ trong đoạn đó.
function parseCards(html, cfg) {
  const now = Date.now();
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const order = [], byId = new Map(); let m;
  while ((m = anchorRe.exec(html))) {
    const href = attr('<a ' + m[1] + '>', 'href'); if (!href) continue;
    const u = abs(href, cfg.base); const mm = u.match(cfg.jobRe); if (!mm) continue;
    const id = mm[1] || mm[2];
    if (!id) continue;
    const title = (attr('<a ' + m[1] + '>', 'title') || txt(m[2])).replace(/^(mới|hot|gấp|tuyển gấp|new)\s+/i, '').trim();
    let e = byId.get(id);
    if (!e) { e = { id, url: cfg.cleanUrl ? cfg.cleanUrl(u) : u.replace(/#.*$/, ''), start: m.index, titles: [] }; byId.set(id, e); order.push(e); }
    if (title && title.length > 2 && title.length < 250) e.titles.push(title);
  }
  const out = [];
  for (let i = 0; i < order.length; i++) {
    const e = order[i];
    const seg = html.slice(e.start, i + 1 < order.length ? order[i + 1].start : e.start + 5000);
    const title = e.titles.sort((a, b) => b.length - a.length)[0]; if (!title) continue;
    let company = '';
    if (cfg.companyRe) {
      const cm = [...seg.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)].find((a) => { const h = abs(attr('<a ' + a[1] + '>', 'href'), cfg.base); return cfg.companyRe.test(h) && !cfg.jobRe.test(h); });
      if (cm) company = attr('<a ' + cm[1] + '>', 'title') || txt(cm[2]);
    }
    const lines = lineText(seg).filter((l) => l.length < 160);
    const nl = lines.map(norm);
    const ti = norm(title);
    if (!company) { const k = nl.findIndex((l, j) => j > 0 && l !== ti && !SAL_RE.test(l) && !isPlace(l) && l.length > 3 && !/^(moi|hot|gap|luu|ung tuyen)/.test(l)); if (k > 0) company = lines[k]; }
    const si = nl.findIndex((l) => SAL_RE.test(l) && !/kinh nghiem/.test(l) && l !== ti);
    const li = nl.findIndex((l, j) => j !== si && l !== ti && l.length < 90 && isPlace(l) && !SAL_RE.test(l));
    const joined = nl.join(' | ');
    let deadline = dateFrom(joined, /(?:han nop|het han|ngay het han nop ho so|deadline)[^0-9]{0,15}(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
    const left = joined.match(/con\s*:?\s*(\d+)\s*ngay/);
    if (!deadline && left) deadline = new Date(now + +left[1] * 864e5).toISOString();
    const posted = dateFrom(joined, /(?:cap nhat|ngay dang|dang ngay)[^0-9]{0,12}(\d{1,2})[/-](\d{1,2})[/-](\d{4})/) || relDate(joined.match(/cap nhat[^|]*/)?.[0] || '', now);
    const exp = lines.find((l, j) => /kinh nghiem/.test(nl[j]) && l.length < 60) || '';
    const lvl = lines.find((l, j) => /^(nhan vien|truong nhom|truong phong|quan ly|giam doc|thuc tap|moi tot nghiep|chuyen vien|ky thuat vien|ky su)/.test(nl[j]) && l.length < 50 && nl[j] !== ti) || '';
    const type = lines.find((l, j) => /^(toan thoi gian|ban thoi gian|thuc tap|hop dong|lam tu xa|remote|freelance)/.test(nl[j]) && l.length < 40) || '';
    out.push({
      external_id: e.id, url: e.url, title, company,
      salary_text: si >= 0 ? lines[si].replace(/^lương\s*:?\s*/i, '') : '',
      location: li >= 0 ? lines[li] : '',
      deadline_at: deadline, posted_at: posted,
      level: [exp, lvl].filter(Boolean).join(' · '), employment_type: type,
      remote: /lam tu xa|remote/.test(joined),
    });
  }
  return out;
}
async function htmlSource(url, cfg) {
  const r = await getOk(url, { headers: { accept: 'text/html,application/xhtml+xml' } });
  let html = (await r.text()).slice(0, 2_500_000);
  if (cfg.marker) { const a = html.indexOf(cfg.marker), b = html.lastIndexOf(cfg.marker); if (a >= 0) html = html.slice(Math.max(0, a - 3000), b + 8000); }
  const items = parseCards(html, cfg);
  if (!items.length && !/(khong tim thay|khong co ket qua|0 viec lam|chua co viec|no jobs? found|khong co tin)/.test(norm(txt(html).slice(0, 200000)))) {
    throw new SrcError('parse', 'Không nhận ra danh sách tin trên trang (có thể trang đã đổi giao diện)');
  }
  return items;
}

/* ======================= các nguồn ======================= */
// kind: 'api' = API chính thức công khai; 'public' = dữ liệu công khai, kiểm tra robots.txt trước khi đọc.
const SOURCES = {
  vnw: {
    name: 'VietnamWorks', kind: 'public', site: 'https://www.vietnamworks.com', ttl: 10,
    async run(p) {
      const body = { userId: 0, query: p.q, filter: [], ranges: [], order: [], hitsPerPage: 50, page: p.page,
        retrieveFields: ['jobId', 'jobTitle', 'jobUrl', 'alias', 'companyName', 'prettySalary', 'salaryMin', 'salaryMax', 'isSalaryVisible', 'workingLocations', 'address', 'approvedOn', 'createdOn', 'expiredOn', 'jobLevelVI', 'jobLevel', 'skills', 'typeWorkingId'] };
      const j = await getJson('https://ms.vietnamworks.com/job-search/v1.0/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const list = Array.isArray(j.data) ? j.data : Array.isArray(j.data && j.data.hits) ? j.data.hits : null;
      if (!list) throw new SrcError('api', 'API trả về dữ liệu không đúng dạng');
      return list.map((x) => ({
        external_id: x.jobId, title: x.jobTitle, company: x.companyName,
        location: uniq((x.workingLocations || []).map((w) => w.cityNameVI || w.cityName || w.cityNameEN)).join(', ') || x.address,
        salary_text: x.prettySalary || (x.isSalaryVisible === false ? 'Thương lượng' : ''),
        posted_at: x.approvedOn || x.createdOn, deadline_at: x.expiredOn,
        level: x.jobLevelVI || x.jobLevel, employment_type: x.typeWorkingId === 2 ? 'Bán thời gian' : '',
        tags: x.skills, base: 'https://www.vietnamworks.com/',
        url: x.jobUrl || (x.alias && x.jobId ? `https://www.vietnamworks.com/${x.alias}-${x.jobId}-jv` : ''),
      }));
    },
  },
  topcv: {
    name: 'TopCV', kind: 'public', site: 'https://www.topcv.vn', pg: true, ttl: 10,
    run: (p) => htmlSource(`https://www.topcv.vn/tim-viec-lam-${slug(p.q)}${p.page ? '?page=' + (p.page + 1) : ''}`, {
      base: 'https://www.topcv.vn/', marker: '/viec-lam/',
      jobRe: /^https:\/\/www\.topcv\.vn\/(?:viec-lam\/[^/?#]+\/(\d+)\.html|brand\/[^/?#]+\/tuyen-dung\/[^?#]*?-j(\d+)\.html)/,
      companyRe: /^https:\/\/www\.topcv\.vn\/(?:cong-ty\/[^/?#]+\/\d+\.html|brand\/)/,
      cleanUrl: (u) => u.replace(/[?#].*$/, ''),
    }),
  },
  careerviet: {
    name: 'CareerViet', kind: 'public', site: 'https://careerviet.vn', pg: true, ttl: 10,
    run: (p) => htmlSource(`https://careerviet.vn/viec-lam/${slug(p.q)}-k${p.page ? '-trang-' + (p.page + 1) : ''}-vi.html`, {
      base: 'https://careerviet.vn/', marker: '/tim-viec-lam/',
      jobRe: /^https:\/\/careerviet\.vn\/(?:vi|en)\/tim-viec-lam\/[^?#]+\.([0-9A-F]{8})\.html/i,
      companyRe: /^https:\/\/careerviet\.vn\/(?:vi|en)\/nha-tuyen-dung\/[^?#]+\.[0-9A-F]{8}\.html/i,
    }),
  },
  careerlink: {
    name: 'CareerLink', kind: 'public', site: 'https://www.careerlink.vn', pg: true, ttl: 10,
    run: (p) => htmlSource(`https://www.careerlink.vn/vieclam/list?keyword=${encodeURIComponent(p.q)}&keyword_use=A${p.page ? '&page=' + (p.page + 1) : ''}`, {
      base: 'https://www.careerlink.vn/', marker: '/tim-viec-lam/',
      jobRe: /^https:\/\/www\.careerlink\.vn\/(?:en\/)?tim-viec-lam\/[^/?#]+\/(\d+)/,
      companyRe: /^https:\/\/www\.careerlink\.vn\/(?:en\/)?viec-lam-cua\/[^/?#]+\/\d+/,
      cleanUrl: (u) => u.replace(/[?#].*$/, ''),
    }),
  },
  jobsgo: {
    name: 'JobsGO', kind: 'public', site: 'https://jobsgo.vn', pg: true, ttl: 10,
    run: (p) => htmlSource(`https://jobsgo.vn/viec-lam-${slug(p.q)}.html${p.page ? '?page=' + (p.page + 1) : ''}`, {
      base: 'https://jobsgo.vn/', marker: '/viec-lam/',
      jobRe: /^https:\/\/jobsgo\.vn\/viec-lam\/[^?#]+?-(\d{6,})\.html/,
      companyRe: /^https:\/\/jobsgo\.vn\/tuyen-dung\/[^?#]+?-\d+\.html/,
      cleanUrl: (u) => u.replace(/[?#].*$/, ''),
    }),
  },
  vieclam24h: {
    name: 'Vieclam24h', kind: 'public', site: 'https://vieclam24h.vn',
    allowed: false, reason: 'robots.txt của Vieclam24h chặn mọi đường dẫn có “?q”, tức chặn trang tìm kiếm. App chỉ mở link sang trang của họ.',
  },
  topdev: {
    name: 'TopDev', kind: 'public', site: 'https://topdev.vn', pg: true, ttl: 10,
    async run(p) {
      const qs = new URLSearchParams({ keyword: p.q, page: String(p.page + 1), page_size: '50', locale: 'vi_VN', ordering: 'newest_job',
        'fields[job]': 'id,slug,title,salary,company,skills_arr,skills_str,addresses,published,refreshed,detail_url,job_url,job_levels_str,job_types_str,experiences_str,expires',
        'fields[company]': 'display_name,slug' });
      const j = await getJson('https://api.topdev.vn/td/v2/jobs?' + qs);
      if (!Array.isArray(j.data)) throw new SrcError('api', 'API trả về dữ liệu không đúng dạng');
      const addr = (a) => { if (!a) return ''; if (typeof a === 'string') return a; return a.sort_addresses || a.address_region_list || a.address_short_region_list || (Array.isArray(a.full_addresses) ? uniq(a.full_addresses.map((x) => (typeof x === 'string' ? x : x.province || x.region || ''))).join(', ') : ''); };
      const sal = (s) => (!s ? '' : typeof s === 'string' ? s : s.value || s.text || '');
      return j.data.map((x) => ({
        external_id: x.id, title: x.title, company: x.company && (x.company.display_name || x.company.name),
        location: addr(x.addresses), salary_text: sal(x.salary),
        posted_at: x.refreshed || x.published, deadline_at: x.expires,
        level: x.job_levels_str || x.experiences_str, employment_type: x.job_types_str,
        tags: Array.isArray(x.skills_arr) ? x.skills_arr : String(x.skills_str || '').split(','),
        base: 'https://topdev.vn/', url: x.detail_url || x.job_url || (x.slug && x.id ? `https://topdev.vn/viec-lam/${x.slug}-${x.id}` : ''),
      }));
    },
  },
  linkedin: {
    name: 'LinkedIn', kind: 'public', site: 'https://www.linkedin.com',
    allowed: false, reason: 'LinkedIn cấm công cụ tự động truy cập nếu chưa được LinkedIn cho phép bằng văn bản (ghi trong robots.txt và điều khoản). App chỉ mở link sang LinkedIn.',
  },
};
const sourceList = () => Object.entries(SOURCES).map(([id, s]) => ({ id, name: s.name, kind: s.kind, allowed: s.allowed !== false, reason: s.reason || '', paged: !!s.pg }));

/* ======================= D1 (Save + Monitor) ======================= */
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS jobs (source_id TEXT NOT NULL, external_id TEXT NOT NULL, title TEXT NOT NULL, company TEXT, location TEXT, salary_text TEXT, salary_min REAL, salary_max REAL, salary_currency TEXT, salary_period TEXT, posted_at TEXT, deadline_at TEXT, url TEXT NOT NULL, tags TEXT, level TEXT, employment_type TEXT, remote INTEGER DEFAULT 0, description TEXT, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, seen_count INTEGER DEFAULT 1, PRIMARY KEY (source_id, external_id))',
  'CREATE INDEX IF NOT EXISTS jobs_last_seen ON jobs (last_seen_at)',
  'CREATE TABLE IF NOT EXISTS source_status (source_id TEXT PRIMARY KEY, status TEXT, error_type TEXT, http_status INTEGER, message TEXT, last_run_at TEXT, last_ok_at TEXT, last_error_at TEXT, last_count INTEGER, ms INTEGER, runs INTEGER DEFAULT 0, ok_runs INTEGER DEFAULT 0, error_runs INTEGER DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS source_events (id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT, at TEXT, status TEXT, error_type TEXT, http_status INTEGER, message TEXT, ms INTEGER, count INTEGER, query TEXT)',
  'CREATE INDEX IF NOT EXISTS source_events_at ON source_events (source_id, at)',
];
let SCHEMA_OK = false;
function d1(env) {
  if (env.DB && typeof env.DB.prepare === 'function') {
    return { kind: 'binding', async q(sql, params = []) { const st = env.DB.prepare(sql); const r = await (params.length ? st.bind(...params) : st).all(); return r.results || []; } };
  }
  if (env.CF_ACCOUNT_ID && env.CF_API_TOKEN && env.D1_DATABASE_ID) {
    const url = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/d1/database/${env.D1_DATABASE_ID}/query`;
    return {
      kind: 'rest',
      async q(sql, params = []) {
        const r = await fetchT(url, { method: 'POST', headers: { authorization: 'Bearer ' + env.CF_API_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify({ sql, params }) }, 10000);
        const j = await r.json().catch(() => ({}));
        if (!r.ok || j.success === false) { const m = (j.errors && j.errors[0] && j.errors[0].message) || 'HTTP ' + r.status; throw new SrcError(r.status === 401 || r.status === 403 ? 'auth' : 'api', 'D1: ' + m, r.status); }
        const res = Array.isArray(j.result) ? j.result : [];
        return (res[res.length - 1] || {}).results || [];
      },
    };
  }
  return null;
}
const MIGRATE = ['ALTER TABLE source_status ADD COLUMN server TEXT', 'ALTER TABLE source_events ADD COLUMN server TEXT'];
async function ensureSchema(db) {
  if (SCHEMA_OK) return;
  for (const s of SCHEMA) await db.q(s);
  for (const m of MIGRATE) { try { await db.q(m); } catch { /* cột đã có */ } }
  SCHEMA_OK = true;
}
const lit = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? (Number.isFinite(v) ? String(v) : 'NULL') : typeof v === 'boolean' ? (v ? '1' : '0') : "'" + String(v).replace(/\u0000/g, '').replace(/'/g, "''") + "'");
const JOB_COLS = ['source_id', 'external_id', 'title', 'company', 'location', 'salary_text', 'salary_min', 'salary_max', 'salary_currency', 'salary_period', 'posted_at', 'deadline_at', 'url', 'tags', 'level', 'employment_type', 'remote', 'description', 'first_seen_at', 'last_seen_at'];
async function saveJobs(db, items) {
  await ensureSchema(db);
  const now = new Date().toISOString();
  for (let i = 0; i < items.length; i += 20) {
    const rows = items.slice(i, i + 20).map((it) => '(' + JOB_COLS.map((c) => lit(c === 'tags' ? JSON.stringify(it.tags || []) : c === 'first_seen_at' || c === 'last_seen_at' ? now : c === 'remote' ? !!it.remote : it[c])).join(',') + ')');
    const upd = JOB_COLS.filter((c) => !['source_id', 'external_id', 'first_seen_at'].includes(c)).map((c) => c === 'description' ? 'description=COALESCE(NULLIF(excluded.description,\'\'),jobs.description)' : `${c}=excluded.${c}`).join(',');
    await db.q(`INSERT INTO jobs (${JOB_COLS.join(',')}) VALUES ${rows.join(',')} ON CONFLICT(source_id, external_id) DO UPDATE SET ${upd}, seen_count=jobs.seen_count+1`);
  }
}
const MON = new Map(); // trạng thái trong bộ nhớ khi chưa nối D1
async function monitor(db, rec, query) {
  const prev = MON.get(rec.source_id) || { runs: 0, ok_runs: 0, error_runs: 0 };
  const isErr = rec.status === 'error' || rec.status === 'not_allowed';
  MON.set(rec.source_id, { ...prev, ...rec, runs: prev.runs + 1, ok_runs: prev.ok_runs + (isErr ? 0 : 1), error_runs: prev.error_runs + (isErr ? 1 : 0), last_run_at: rec.at, last_ok_at: isErr ? prev.last_ok_at : rec.at, last_error_at: isErr ? rec.at : prev.last_error_at });
  if (!db) return;
  await ensureSchema(db);
  await db.q(`INSERT INTO source_status (source_id,status,error_type,http_status,message,last_run_at,last_ok_at,last_error_at,last_count,ms,server,runs,ok_runs,error_runs) VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?,?)
    ON CONFLICT(source_id) DO UPDATE SET status=excluded.status, error_type=excluded.error_type, http_status=excluded.http_status, message=excluded.message, last_run_at=excluded.last_run_at,
    last_ok_at=COALESCE(excluded.last_ok_at, source_status.last_ok_at), last_error_at=COALESCE(excluded.last_error_at, source_status.last_error_at), last_count=excluded.last_count, ms=excluded.ms, server=excluded.server,
    runs=source_status.runs+1, ok_runs=source_status.ok_runs+excluded.ok_runs, error_runs=source_status.error_runs+excluded.error_runs`,
  [rec.source_id, rec.status, rec.error_type, rec.http_status, rec.message, rec.at, isErr ? null : rec.at, isErr ? rec.at : null, rec.count, rec.ms, rec.server || null, isErr ? 0 : 1, isErr ? 1 : 0]);
  if (isErr || rec.status === 'empty') await db.q('INSERT INTO source_events (source_id,at,status,error_type,http_status,message,ms,count,query,server) VALUES (?,?,?,?,?,?,?,?,?,?)', [rec.source_id, rec.at, rec.status, rec.error_type, rec.http_status, rec.message, rec.ms, rec.count, String(query || '').slice(0, 120), rec.server || null]);
  if (Math.random() < 0.02) await db.q("DELETE FROM source_events WHERE at < ?", [new Date(Date.now() - 30 * 864e5).toISOString()]);
}
// Chạy việc ghi D1 sau khi đã trả kết quả (nếu nền tảng hỗ trợ), lỗi D1 được ghi vào trạng thái riêng.
let D1_LAST_ERROR = null;
function background(ctx, fn) {
  const p = fn().then(() => { D1_LAST_ERROR = null; }).catch((e) => { D1_LAST_ERROR = { at: new Date().toISOString(), type: e.type || 'api', message: String(e.message || e).slice(0, 300) }; });
  if (ctx) ctx.waitUntil(p); else return p;
}

/* ======================= /api/search ======================= */
const CACHE = new Map();
async function search(u, env, ctx) {
  const src = u.searchParams.get('src');
  const S = SOURCES[src];
  if (!S) return json({ error: 'Không có nguồn ' + src }, 400);
  const p = {
    q: (u.searchParams.get('q') || '').trim().slice(0, 120),
    loc: u.searchParams.get('loc') || 'all', exp: u.searchParams.get('exp') || 'all', type: u.searchParams.get('type') || '',
    days: Math.max(0, Math.min(90, +u.searchParams.get('days') || 0)), page: Math.max(0, Math.min(9, +u.searchParams.get('page') || 0)),
  };
  if (!p.q) return json({ error: 'Thiếu từ khoá' }, 400);
  const db = d1(env);
  const at = new Date().toISOString();
  if (S.allowed === false) {
    const rec = { source_id: src, status: 'not_allowed', error_type: 'not_allowed', http_status: null, message: S.reason, ms: 0, count: 0, at, server: SERVER };
    const bg = background(ctx, () => monitor(db, rec, p.q)); if (bg) await bg;
    return json({ ...rec, fetched_at: at, items: [] });
  }
  const key = src + '|' + p.q.toLowerCase() + '|' + p.page;
  const hit = CACHE.get(key);
  if (hit && Date.now() - hit.t < (S.ttl || 10) * 60e3) return json({ ...hit.body, cached: true });
  const t0 = Date.now();
  let items = [], err = null;
  try {
    const raw = await Promise.race([S.run(p), new Promise((_, rej) => setTimeout(() => rej(new SrcError('timeout', 'Nguồn chạy quá 20 giây')), 20000))]);
    items = dedupe((raw || []).map((x) => normalize(src, x, at)));
  } catch (e) { err = e instanceof SrcError ? e : new SrcError('api', String((e && e.message) || e)); }
  const rec = { source_id: src, status: err ? (err.type === 'not_allowed' ? 'not_allowed' : 'error') : items.length ? 'ok' : 'empty', error_type: err ? err.type : null, http_status: err ? err.http : null, message: err ? err.message : '', ms: Date.now() - t0, count: items.length, at, server: SERVER };
  logRun(rec, p.q);
  const body = { ...rec, fetched_at: at, d1: db ? db.kind : null, items };
  if (!err) { CACHE.set(key, { t: Date.now(), body }); if (CACHE.size > 200) CACHE.delete(CACHE.keys().next().value); }
  const bg = background(ctx, async () => { await monitor(db, rec, p.q); if (db && items.length) await saveJobs(db, items); });
  if (bg) await bg;
  return json(body, err && err.type !== 'not_allowed' ? 502 : 200);
}

/* ======================= /api/jobs, /api/status, /api/health ======================= */
async function storedJobs(u, env) {
  const db = d1(env);
  if (!db) return json({ d1: null, items: [], error: 'Chưa nối D1' }, 200);
  await ensureSchema(db);
  const q = (u.searchParams.get('q') || '').trim().slice(0, 80), src = u.searchParams.get('src') || '';
  const days = Math.max(1, Math.min(365, +u.searchParams.get('days') || 30)), limit = Math.max(1, Math.min(300, +u.searchParams.get('limit') || 150));
  const where = ['last_seen_at >= ?'], params = [new Date(Date.now() - days * 864e5).toISOString()];
  if (src) { where.push('source_id = ?'); params.push(src); }
  for (const w of q.split(/\s+/).filter(Boolean).slice(0, 5)) { where.push('(title LIKE ? OR company LIKE ? OR tags LIKE ?)'); params.push('%' + w + '%', '%' + w + '%', '%' + w + '%'); }
  const rows = await db.q(`SELECT * FROM jobs WHERE ${where.join(' AND ')} ORDER BY last_seen_at DESC LIMIT ${limit}`, params);
  const total = (await db.q('SELECT COUNT(*) AS n FROM jobs'))[0];
  return json({ d1: db.kind, total: total ? total.n : 0, items: rows.map((r) => ({ ...r, remote: !!r.remote, tags: (() => { try { return JSON.parse(r.tags || '[]'); } catch { return []; } })() })) });
}
async function status(env) {
  const db = d1(env);
  const out = { server: SERVER, d1: db ? db.kind : null, d1_error: D1_LAST_ERROR, sources: sourceList(), status: [], events: [], jobs_total: null };
  if (db) {
    try {
      await ensureSchema(db);
      out.status = await db.q('SELECT * FROM source_status ORDER BY source_id');
      out.events = await db.q('SELECT * FROM source_events ORDER BY id DESC LIMIT 40');
      out.jobs_total = ((await db.q('SELECT COUNT(*) AS n FROM jobs'))[0] || {}).n ?? 0;
    } catch (e) { out.d1_error = { at: new Date().toISOString(), type: e.type || 'api', message: String(e.message || e) }; }
  }
  if (!out.status.length) out.status = [...MON.values()];
  return json(out);
}
async function health(env) {
  const db = d1(env);
  let d1ok = null, d1err = null;
  if (db) { try { await ensureSchema(db); d1ok = true; } catch (e) { d1ok = false; d1err = String(e.message || e); } }
  return json({ ok: true, version: '1.3', server: SERVER, region: REGION(), ai: !!(env.AI || (env.LLM_API_KEY && env.LLM_BASE_URL)), d1: db ? db.kind : null, d1_ok: d1ok, d1_error: d1err, sources: sourceList() });
}

/* ======================= đọc một tin từ link ======================= */
function findJobPosting(d) {
  if (!d || typeof d !== 'object') return null;
  if (Array.isArray(d)) { for (const x of d) { const r = findJobPosting(x); if (r) return r; } return null; }
  const t = d['@type'];
  if (t === 'JobPosting' || (Array.isArray(t) && t.includes('JobPosting'))) return d;
  for (const k of ['@graph', 'mainEntity', 'itemListElement', 'item']) if (d[k]) { const r = findJobPosting(d[k]); if (r) return r; }
  return null;
}
async function scan(u) {
  const target = (u.searchParams.get('url') || '').trim();
  if (!/^https?:\/\/[^/]+\.[^/]+/i.test(target)) return json({ error: 'Link không hợp lệ' }, 400);
  let r;
  try { r = await getOk(target, { headers: { accept: 'text/html,application/xhtml+xml' } }); }
  catch (e) { return json({ error: e.message, error_type: e.type || 'api' }, e.type === 'not_allowed' ? 403 : 502); }
  const html = (await r.text()).slice(0, 1200000);
  let jp = null;
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { jp = findJobPosting(JSON.parse(m[1].trim())); } catch { jp = null; }
    if (jp) break;
  }
  const meta = (name) => { const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]*content=["']([^"']*)["']`, 'i')) || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${name}["']`, 'i')); return m ? decode(m[1]).trim() : ''; };
  if (jp) {
    const org = jp.hiringOrganization; const locs = [].concat(jp.jobLocation || []);
    const place = uniq(locs.map((l) => { const a = (l && l.address) || {}; return typeof a === 'string' ? a : a.addressLocality || a.addressRegion || a.streetAddress || ''; })).join(', ');
    const bs = jp.baseSalary && (jp.baseSalary.value || jp.baseSalary);
    let salary = '', sal = null;
    if (bs && typeof bs === 'object' && (bs.minValue || bs.maxValue || bs.value)) {
      const cur = (jp.baseSalary.currency || bs.currency || 'VND').toUpperCase(); const per = /YEAR/i.test(bs.unitText || '') ? 'year' : 'month';
      const lo = +(bs.minValue || bs.value || bs.maxValue), hi = +(bs.maxValue || bs.value || bs.minValue);
      if (lo) { sal = { min: lo, max: hi, cur, per }; salary = `${lo.toLocaleString('vi-VN')}–${hi.toLocaleString('vi-VN')} ${cur}/${per === 'year' ? 'năm' : 'tháng'}`; }
    }
    return json({ item: {
      title: decode(jp.title || meta('og:title')), company: decode((org && (org.name || org)) || ''), location: decode(place) || (jp.jobLocationType === 'TELECOMMUTE' ? 'Remote' : ''),
      salary, sal, posted: iso(jp.datePosted), deadline: iso(jp.validThrough), type: [].concat(jp.employmentType || []).join(', '),
      remote: jp.jobLocationType === 'TELECOMMUTE', desc: strip(decode(jp.description || '')).slice(0, 9000), url: target } });
  }
  const title = meta('og:title') || txt((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
  const body = strip((html.match(/<body[\s\S]*<\/body>/i) || [html])[0].slice(0, 500000).replace(/<(nav|footer|header|noscript|svg)[\s\S]*?<\/\1>/gi, ' '));
  if (!title && body.length < 100) return json({ error: 'Trang không có nội dung đọc được' }, 422);
  return json({ item: { title: title || 'Tin từ ' + new URL(target).hostname, company: meta('og:site_name'), desc: (meta('description') + '\n' + body).trim().slice(0, 9000), url: target }, partial: true });
}

/* ======================= AI ======================= */
function parseJSON(t) {
  if (t && typeof t === 'object') return t;
  const s = String(t || '').replace(/```(?:json)?/gi, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}
async function ai(req, env) {
  const body = await req.json().catch(() => ({}));
  const prompt = String(body.prompt || '').slice(0, 24000);
  if (!prompt) return json({ error: 'Thiếu nội dung' }, 400);
  const sys = 'Bạn là trợ lý tìm việc cho người Việt. Viết tiếng Việt tự nhiên, ngắn gọn, đúng sự thật; không bịa thông tin về ứng viên hay công ty.' + (body.json ? ' Chỉ trả về đúng một đối tượng JSON hợp lệ, không thêm chữ nào khác.' : '');
  const messages = [{ role: 'system', content: sys }, { role: 'user', content: prompt }];
  let text = '';
  if (env.LLM_API_KEY && env.LLM_BASE_URL) {
    const r = await fetch(env.LLM_BASE_URL.replace(/\/$/, '') + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.LLM_API_KEY }, body: JSON.stringify({ model: env.LLM_MODEL || 'gpt-4o-mini', messages, temperature: 0.4 }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j.error && j.error.message) || 'AI lỗi ' + r.status);
    text = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
  } else if (env.AI) {
    const models = uniq([env.AI_MODEL, '@cf/google/gemma-4-26b-a4b-it', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct']);
    let err = null;
    for (const m of models) {
      try {
        const out = await env.AI.run(m, { messages, max_tokens: 2048, temperature: 0.4 });
        const v = out && (out.response ?? (out.choices && out.choices[0] && out.choices[0].message && out.choices[0].message.content));
        text = typeof v === 'string' ? v : v ? JSON.stringify(v) : '';
        if (text) break;
      } catch (e) { err = e; }
    }
    if (!text) throw err || new Error('AI không trả lời');
  } else {
    return json({ error: 'Chưa bật AI: thêm LLM_BASE_URL, LLM_API_KEY, LLM_MODEL (Vercel hoặc Cloudflare), hoặc binding Workers AI tên AI (Cloudflare)' }, 503);
  }
  if (body.json) { const data = parseJSON(text); return data ? json({ data }) : json({ error: 'AI trả về sai định dạng', text }, 502); }
  return json({ text: text.trim() });
}

export default async function handler(req, context) {
  const e = typeof process !== 'undefined' && process.env ? process.env : {};
  const env = { LLM_BASE_URL: e.LLM_BASE_URL, LLM_API_KEY: e.LLM_API_KEY, LLM_MODEL: e.LLM_MODEL, CF_ACCOUNT_ID: e.CF_ACCOUNT_ID, CF_API_TOKEN: e.CF_API_TOKEN, D1_DATABASE_ID: e.D1_DATABASE_ID };
  return (await handleApi(req, env, context)) || json({ error: 'Không có đường dẫn này' }, 404);
}
