// Search Việc — hàm API chạy trên Vercel (Edge Function). Giao diện là file /index.html.
// /api/health   kiểm tra
// /api/search   ?src=vnw|topdev|linkedin|remotive|remoteok|jobicy|himalayas&q=&loc=&exp=&type=&days=&page=
// /api/scan     ?url=   đọc một tin từ link
// /api/ai       POST {prompt, json}   cần biến môi trường LLM_BASE_URL, LLM_API_KEY, LLM_MODEL
export const config = { runtime: 'edge' };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const LI_LOC = { all: 'Vietnam', hn: 'Hanoi, Vietnam', hcm: 'Ho Chi Minh City, Vietnam', dn: 'Da Nang, Vietnam', hp: 'Haiphong, Vietnam', ct: 'Can Tho, Vietnam', bd: 'Binh Duong, Vietnam', remote: 'Worldwide' };

const json = (o, status = 200, h = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', ...h } });

// Trả về Response cho /api/*, hoặc null nếu không phải đường dẫn API.
async function handleApi(req, env, ctx) {
  const u = new URL(req.url);
  if (!u.pathname.startsWith('/api')) return null;
  if (req.method === 'OPTIONS') return new Response(null, { headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST', 'access-control-allow-headers': 'content-type' } });
  const op = (u.pathname.match(/^\/api\/([a-z]+)/) || [])[1] || u.searchParams.get('op') || '';
  try {
    if (op === 'health') return json({ ok: true, ai: !!(env.AI || (env.LLM_API_KEY && env.LLM_BASE_URL)), sources: Object.keys(SRC) });
    if (op === 'search') return await search(u, ctx);
    if (op === 'scan') return await scan(u);
    if (op === 'ai' && req.method === 'POST') return await ai(req, env);
    return json({ error: 'Không có đường dẫn này' }, 404);
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 500);
  }
}

/* ---------------- tiện ích ---------------- */
async function get(url, opt = {}) {
  const r = await fetch(url, { ...opt, redirect: 'follow', headers: { 'user-agent': UA, 'accept-language': 'vi-VN,vi;q=0.9,en;q=0.8', ...(opt.headers || {}) } });
  if (!r.ok) throw new Error('Trang trả về lỗi ' + r.status);
  return r;
}
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…' };
const decode = (s) => String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e.toLowerCase()] ?? m));
const strip = (h) => decode(String(h || '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|li|div|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t\r\f\v]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
const txt = (h) => strip(h).replace(/\s+/g, ' ').trim();
const uniq = (a) => [...new Set(a.filter(Boolean))];
const abs = (u, base) => { if (!u) return ''; try { return new URL(u, base).href; } catch { return ''; } };
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd');
function iso(v) {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'object') v = v.datetime || v.date || v.value || '';
  if (typeof v === 'number' || /^\d{9,13}$/.test(String(v))) { const n = +v; const d = new Date(n < 1e12 ? n * 1000 : n); return isNaN(d) ? '' : d.toISOString(); }
  const s = String(v).trim();
  const m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?:[ T](\d{1,2}):(\d{2}))?/); // dd-mm-yyyy
  if (m) { const d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1], +(m[4] || 0) - 7, +(m[5] || 0))); return isNaN(d) ? '' : d.toISOString(); }
  const d = new Date(s.replace(' ', 'T'));
  return isNaN(d) ? '' : d.toISOString();
}
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('Trang phản hồi quá chậm')), ms))]);
const words = (q) => norm(q).split(/[^a-z0-9+#.]+/).filter((w) => w.length > 1);
const matchAny = (q) => { const w = words(q); return (t) => !w.length || w.some((x) => norm(t).includes(x)); };

/* ---------------- tìm kiếm ---------------- */
async function search(u, ctx) {
  const src = u.searchParams.get('src');
  const fn = SRC[src];
  if (!fn) return json({ error: 'Không có nguồn ' + src }, 400);
  const p = {
    q: (u.searchParams.get('q') || '').trim().slice(0, 120),
    loc: u.searchParams.get('loc') || 'all',
    exp: u.searchParams.get('exp') || 'all',
    type: u.searchParams.get('type') || '',
    days: Math.max(0, Math.min(90, +u.searchParams.get('days') || 0)),
    page: Math.max(0, Math.min(9, +u.searchParams.get('page') || 0)),
  };
  if (!p.q) return json({ error: 'Thiếu từ khoá' }, 400);
  const key = new Request('https://cache.searchviec.local/' + src + '?' + new URLSearchParams(p));
  let cache = null;
  try { cache = caches.default; const hit = await cache.match(key); if (hit) return hit; } catch { cache = null; }
  const t0 = Date.now();
  try {
    let items = await withTimeout(fn(p), 15000);
    items = (items || []).filter((x) => x && x.title && /^https?:\/\//.test(x.url || '')).map((x) => ({ ...x, src, id: src + ':' + x.url, title: String(x.title).trim().slice(0, 200) }));
    const seen = new Set();
    items = items.filter((x) => !seen.has(x.url) && seen.add(x.url)).slice(0, 120);
    const res = json({ src, items, ms: Date.now() - t0, fetchedAt: new Date().toISOString() }, 200, { 'cache-control': 'public, max-age=600' });
    if (cache && items.length && ctx && ctx.waitUntil) ctx.waitUntil(cache.put(key, res.clone()).catch(() => {}));
    return res;
  } catch (e) {
    return json({ src, items: [], error: String((e && e.message) || e) }, 502);
  }
}

const SRC = {
  // VietnamWorks: API tìm kiếm mà chính trang vietnamworks.com dùng
  async vnw(p) {
    const body = { userId: 0, query: p.q, filter: [], ranges: [], order: [], hitsPerPage: 50, page: p.page,
      retrieveFields: ['jobId', 'jobTitle', 'jobUrl', 'alias', 'companyName', 'prettySalary', 'salaryMin', 'salaryMax', 'isSalaryVisible', 'workingLocations', 'address', 'approvedOn', 'createdOn', 'expiredOn', 'jobLevelVI', 'jobLevel', 'skills', 'typeWorkingId', 'benefits'] };
    const r = await get('https://ms.vietnamworks.com/job-search/v1.0/search', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', origin: 'https://www.vietnamworks.com', referer: 'https://www.vietnamworks.com/', 'x-source': 'Page-Container' }, body: JSON.stringify(body) });
    const j = await r.json();
    const list = Array.isArray(j.data) ? j.data : Array.isArray(j.data && j.data.hits) ? j.data.hits : [];
    return list.map((x) => ({
      title: x.jobTitle,
      company: x.companyName,
      location: uniq((x.workingLocations || []).map((w) => w.cityNameVI || w.cityName || w.cityNameEN)).join(', ') || txt(x.address || ''),
      salary: x.prettySalary || (x.isSalaryVisible === false ? 'Thương lượng' : ''),
      posted: iso(x.approvedOn || x.createdOn),
      deadline: iso(x.expiredOn),
      level: x.jobLevelVI || x.jobLevel || '',
      type: x.typeWorkingId === 2 ? 'Bán thời gian' : '',
      tags: (x.skills || []).map((s) => (typeof s === 'string' ? s : s.skillName || s.name)).filter(Boolean).slice(0, 8),
      url: abs(x.jobUrl, 'https://www.vietnamworks.com/') || (x.alias && x.jobId ? `https://www.vietnamworks.com/${x.alias}-${x.jobId}-jv` : ''),
    }));
  },

  // TopDev: API công khai api.topdev.vn
  async topdev(p) {
    const qs = new URLSearchParams({ keyword: p.q, page: String(p.page + 1), page_size: '50', locale: 'vi_VN', ordering: 'newest_job',
      'fields[job]': 'id,slug,title,salary,company,skills_arr,skills_str,addresses,published,refreshed,detail_url,job_url,job_levels_str,job_types_str,experiences_str,expires',
      'fields[company]': 'display_name,slug' });
    const r = await get('https://api.topdev.vn/td/v2/jobs?' + qs, { headers: { accept: 'application/json', origin: 'https://topdev.vn', referer: 'https://topdev.vn/' } });
    const j = await r.json();
    const addr = (a) => { if (!a) return ''; if (typeof a === 'string') return a; return a.sort_addresses || a.address_region_list || a.address_short_region_list || (Array.isArray(a.full_addresses) ? uniq(a.full_addresses.map((x) => (typeof x === 'string' ? x : x.province || x.region || ''))).join(', ') : '') || ''; };
    const sal = (s) => (!s ? '' : typeof s === 'string' ? s : s.value || s.text || (s.min || s.max ? `${s.min || ''}–${s.max || ''} ${s.currency || ''}`.trim() : ''));
    return (j.data || []).map((x) => ({
      title: x.title,
      company: (x.company && (x.company.display_name || x.company.name)) || '',
      location: txt(addr(x.addresses)),
      salary: sal(x.salary),
      posted: iso(x.refreshed || x.published),
      deadline: iso(x.expires),
      level: x.job_levels_str || x.experiences_str || '',
      type: x.job_types_str || '',
      tags: (Array.isArray(x.skills_arr) ? x.skills_arr : String(x.skills_str || '').split(',')).map((s) => (typeof s === 'string' ? s.trim() : s && s.name)).filter(Boolean).slice(0, 8),
      url: abs(x.detail_url || x.job_url, 'https://topdev.vn/') || (x.slug && x.id ? `https://topdev.vn/viec-lam/${x.slug}-${x.id}` : ''),
    }));
  },

  // LinkedIn: trang danh sách việc công khai (không cần đăng nhập)
  async linkedin(p) {
    const base = { keywords: p.q, location: LI_LOC[p.loc] || 'Vietnam' };
    if (p.loc === 'remote' || p.type === 'remote') base.f_WT = '2';
    if (p.type === 'full') base.f_JT = 'F';
    if (p.type === 'part') base.f_JT = 'P';
    const E = { intern: '1', fresher: '2', '1-2': '2,3', '3-5': '3,4', '5+': '4,5' }[p.exp];
    if (E) base.f_E = E;
    if (p.days) base.f_TPR = 'r' + p.days * 86400;
    const starts = [p.page * 50, p.page * 50 + 25];
    const pages = await Promise.allSettled(starts.map((s) => get('https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?' + new URLSearchParams({ ...base, start: String(s) }), { headers: { accept: 'text/html' } }).then((r) => r.text())));
    if (pages.every((x) => x.status === 'rejected')) throw pages[0].reason;
    const html = pages.filter((x) => x.status === 'fulfilled').map((x) => x.value).join('\n');
    return parseLinkedIn(html, p);
  },

  // Remotive: việc remote toàn cầu
  async remotive(p) {
    const r = await get('https://remotive.com/api/remote-jobs?' + new URLSearchParams({ search: p.q, limit: '60' }), { headers: { accept: 'application/json' } });
    const j = await r.json();
    return (j.jobs || []).map((x) => ({
      title: x.title, company: x.company_name, location: x.candidate_required_location || 'Remote', salary: x.salary || '',
      posted: iso(x.publication_date), type: String(x.job_type || '').replace(/_/g, ' '), tags: (x.tags || []).slice(0, 8), remote: true,
      desc: strip(x.description).slice(0, 900), url: x.url,
    }));
  },

  // RemoteOK
  async remoteok(p) {
    const tag = words(p.q)[0] || '';
    const r = await get('https://remoteok.com/api' + (tag ? '?tag=' + encodeURIComponent(tag) : ''), { headers: { accept: 'application/json' } });
    const arr = await r.json();
    const ok = matchAny(p.q);
    return (Array.isArray(arr) ? arr : []).filter((x) => x && x.position && ok([x.position, x.company, (x.tags || []).join(' ')].join(' '))).map((x) => ({
      title: decode(x.position), company: decode(x.company), location: x.location || 'Remote',
      salary: x.salary_min ? `$${(+x.salary_min).toLocaleString('en-US')}–$${(+(x.salary_max || x.salary_min)).toLocaleString('en-US')}/năm` : '',
      sal: x.salary_min ? { min: +x.salary_min, max: +(x.salary_max || x.salary_min), cur: 'USD', per: 'year' } : null,
      posted: iso(x.date || x.epoch), tags: (x.tags || []).slice(0, 8), remote: true, desc: strip(x.description).slice(0, 900), url: x.url || x.apply_url,
    }));
  },

  // Jobicy
  async jobicy(p) {
    const r = await get('https://jobicy.com/api/v2/remote-jobs?' + new URLSearchParams({ count: '50', tag: p.q }), { headers: { accept: 'application/json' } });
    const j = await r.json();
    return (j.jobs || []).map((x) => ({
      title: decode(x.jobTitle), company: decode(x.companyName), location: x.jobGeo || 'Remote', level: x.jobLevel || '',
      type: (x.jobType || []).join(', '),
      salary: x.annualSalaryMin ? `${(+x.annualSalaryMin).toLocaleString('en-US')}–${(+(x.annualSalaryMax || x.annualSalaryMin)).toLocaleString('en-US')} ${x.salaryCurrency || 'USD'}/năm` : '',
      sal: x.annualSalaryMin ? { min: +x.annualSalaryMin, max: +(x.annualSalaryMax || x.annualSalaryMin), cur: x.salaryCurrency || 'USD', per: 'year' } : null,
      posted: iso(x.pubDate), deadline: iso(x.expiryDate), tags: (x.jobIndustry || []).map(decode).slice(0, 6), remote: true,
      desc: strip(x.jobExcerpt || x.jobDescription || '').slice(0, 900), url: x.url,
    }));
  },

  // Himalayas
  async himalayas(p) {
    const r = await get('https://himalayas.app/jobs/api/search?' + new URLSearchParams({ q: p.q, page: String(p.page + 1) }), { headers: { accept: 'application/json' } });
    const j = await r.json();
    const per = (x) => (/month/i.test(x.salaryPeriod || '') ? 'month' : 'year');
    return (j.jobs || j.data || []).map((x) => ({
      title: x.title, company: x.companyName, location: (x.locationRestrictions || []).map((l) => (typeof l === 'string' ? l : l.name || '')).filter(Boolean).join(', ') || 'Toàn cầu',
      salary: x.minSalary ? `${(+x.minSalary).toLocaleString('en-US')}–${(+(x.maxSalary || x.minSalary)).toLocaleString('en-US')} ${x.currency || 'USD'}/${per(x) === 'month' ? 'tháng' : 'năm'}` : '',
      sal: x.minSalary ? { min: +x.minSalary, max: +(x.maxSalary || x.minSalary), cur: x.currency || 'USD', per: per(x) } : null,
      posted: iso(x.pubDate), deadline: iso(x.expiryDate), type: x.employmentType || '', level: (x.seniority || []).join(', '),
      tags: (x.categories || []).slice(0, 6), remote: true, desc: strip(x.excerpt || '').slice(0, 900), url: x.applicationLink || x.guid,
    }));
  },
};

function parseLinkedIn(html, p) {
  const out = [];
  for (const li of String(html).split(/<li[\s>]/i).slice(1)) {
    const g = (re) => { const m = li.match(re); return m ? txt(m[1]) : ''; };
    const href = (li.match(/class="[^"]*base-card__full-link[^"]*"[^>]*href="([^"]+)"/i) || li.match(/href="([^"]*\/jobs\/view\/[^"]+)"/i) || [])[1] || '';
    const url = decode(href).split('?')[0];
    const title = g(/class="[^"]*base-search-card__title[^"]*"[^>]*>([\s\S]*?)<\/h3>/i);
    if (!title || !url) continue;
    const loc = g(/class="[^"]*job-search-card__location[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    out.push({
      title,
      company: g(/class="[^"]*base-search-card__subtitle[^"]*"[^>]*>([\s\S]*?)<\/h4>/i),
      location: loc,
      salary: g(/class="[^"]*job-search-card__salary-info[^"]*"[^>]*>([\s\S]*?)<\/span>/i),
      posted: iso((li.match(/<time[^>]*datetime="([^"]+)"/i) || [])[1] || ''),
      remote: p.loc === 'remote' || p.type === 'remote' || /remote/i.test(loc),
      url: abs(url, 'https://www.linkedin.com/'),
    });
  }
  return out;
}

/* ---------------- đọc một tin từ link ---------------- */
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
  const r = await get(target, { headers: { accept: 'text/html,application/xhtml+xml' } });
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

/* ---------------- AI ---------------- */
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
  const env = { LLM_BASE_URL: e.LLM_BASE_URL, LLM_API_KEY: e.LLM_API_KEY, LLM_MODEL: e.LLM_MODEL };
  return (await handleApi(req, env, context)) || json({ error: 'Không có đường dẫn này' }, 404);
}
