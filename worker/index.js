// เซิร์ฟเวอร์บน Cloudflare Workers: เก็บ API key ไว้หลังบ้าน แล้วส่งคำถามไปหาผู้ให้บริการ AI แทนผู้ใช้
import '../config.js';
import '../providers.js';

const { PROVIDERS, stripCites } = globalThis.HELPDESK_PROVIDERS;
const ENV_KEYS = { gemini: 'GEMINI_API_KEY', openai: 'OPENAI_API_KEY', claude: 'ANTHROPIC_API_KEY' };
const COOKIE = '__Host-helpdesk-admin';
const SESSION_HOURS = 8;
const MIN_PASSWORD = 10;

const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { 'cache-control': 'no-store', ...headers } });
const fail = (status, message) => json({ error: { message } }, status);
const enc = new TextEncoder();

/* ---------- การตั้งค่าใน KV ---------- */
async function loadSettings(env) {
  const saved = (env.SETTINGS && await env.SETTINGS.get('settings', 'json')) || {};
  const s = { provider: 'gemini', search: true, ...saved, keys: { ...saved.keys }, models: { ...saved.models } };
  if (!Object.hasOwn(PROVIDERS, s.provider)) s.provider = 'gemini';
  return s;
}
const keyOf = (env, s, id) => s.keys[id] || env[ENV_KEYS[id]] || '';
const modelOf = (s, id) => s.models[id] || PROVIDERS[id].model;
const mask = (k) => (k ? `••••${k.slice(-4)}` : '');

/* ---------- ล็อกอินผู้ดูแล ---------- */
async function hmac(env, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(`session:${env.ADMIN_PASSWORD}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function sameText(a, b) { // เทียบแบบใช้เวลาคงที่ ทั้งสองค่าเป็น HMAC ยาวเท่ากัน
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
const passwordReady = (env) => typeof env.ADMIN_PASSWORD === 'string' && env.ADMIN_PASSWORD.length >= MIN_PASSWORD;

async function isAdmin(request, env) {
  if (!passwordReady(env)) return false;
  const m = (request.headers.get('cookie') || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=(\\d+)\\.([0-9a-f]+)`));
  return !!m && Number(m[1]) > Date.now() && sameText(m[2], await hmac(env, m[1]));
}
const cookie = (value, maxAge) => `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

async function allowed(limiter, key) {
  return !limiter || (await limiter.limit({ key })).success;
}
const clientIp = (request) => request.headers.get('cf-connecting-ip') || 'local';

async function readBody(request, max) {
  const text = await request.text();
  if (text.length > max) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/* ---------- แชต ---------- */
function cleanMessages(list) {
  if (!Array.isArray(list)) return null;
  const messages = [];
  for (const m of list.slice(-30)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') return null;
    if (m.role === 'user' && m.content.length > 8000) return null;
    const content = stripCites(m.content).slice(0, 20000);
    if (content.trim()) messages.push({ role: m.role, content });
  }
  while (messages.length && messages[0].role !== 'user') messages.shift();
  return messages.length && messages[messages.length - 1].role === 'user' ? messages : null;
}

async function chat(request, env) {
  if (!await allowed(env.CHAT_LIMIT, clientIp(request))) return fail(429, 'มีการถามถี่เกินไป กรุณารอ 1 นาทีแล้วลองใหม่');
  const body = await readBody(request, 700000);
  const messages = body && cleanMessages(body.messages);
  if (!messages) return fail(400, 'ข้อความไม่ถูกต้องหรือยาวเกินไป');

  const s = await loadSettings(env);
  const id = s.provider;
  const key = keyOf(env, s, id);
  if (!key) return fail(503, 'ผู้ดูแลยังไม่ได้ใส่ API key ในหลังบ้าน');
  const model = modelOf(s, id);

  const call = (search) => {
    const r = PROVIDERS[id].chat(key, model, messages, search);
    return fetch(r.url, { method: 'POST', headers: { 'content-type': 'application/json', ...r.headers }, body: JSON.stringify(r.body) });
  };
  const search = body.search !== false && s.search;
  let searchState = search ? 'on' : 'off';
  let res;
  try {
    res = await call(search);
    if (search && [400, 403, 429].includes(res.status)) { // ค้นเว็บไม่ได้ ให้ตอบแบบไม่ค้นแทน
      console.warn('search failed', id, model, res.status, (await res.text()).slice(0, 500));
      res = await call(false);
      searchState = 'failed';
    }
  } catch (e) {
    console.error('upstream unreachable', id, String(e));
    return fail(502, 'เชื่อมต่อผู้ให้บริการ AI ไม่ได้ กรุณาลองใหม่');
  }
  if (!res.ok) {
    // รายละเอียดเก็บใน log ของ Cloudflare ไม่ส่งให้ผู้ใช้ทั่วไป
    console.error('upstream error', id, model, res.status, (await res.text()).slice(0, 500));
    if (res.status === 429) return fail(429, 'โควตาของระบบ AI เต็มชั่วคราว กรุณารอสักครู่แล้วลองใหม่');
    if (res.status >= 500) return fail(502, 'ระบบของผู้ให้บริการ AI ขัดข้องชั่วคราว กรุณาลองใหม่');
    return fail(502, 'ระบบ AI ใช้งานไม่ได้ กรุณาแจ้งผู้ดูแลให้ตรวจ API key และโมเดลในหลังบ้าน');
  }
  return new Response(res.body, {
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-provider': id, 'x-search': searchState },
  });
}

/* ---------- หลังบ้าน ---------- */
function adminView(env, s) {
  const providers = {};
  for (const id of Object.keys(PROVIDERS)) {
    providers[id] = { key: mask(keyOf(env, s, id)), fromSecret: !s.keys[id] && !!env[ENV_KEYS[id]], model: modelOf(s, id) };
  }
  return { provider: s.provider, search: s.search, storage: !!env.SETTINGS, providers };
}
const goodKey = (k) => typeof k === 'string' && /^[\x21-\x7e]{8,400}$/.test(k);

async function admin(request, env, path) {
  if (path === 'login') {
    if (!passwordReady(env)) return fail(503, `ยังไม่ได้ตั้ง ADMIN_PASSWORD ใน Cloudflare หรือสั้นกว่า ${MIN_PASSWORD} ตัว`);
    if (!await allowed(env.LOGIN_LIMIT, clientIp(request))) return fail(429, 'ลองรหัสผิดหลายครั้งเกินไป กรุณารอ 1 นาที');
    const body = await readBody(request, 2000);
    const given = String((body && body.password) || '');
    if (!sameText(await hmac(env, `pw:${given}`), await hmac(env, `pw:${env.ADMIN_PASSWORD}`))) return fail(401, 'รหัสผ่านไม่ถูกต้อง');
    const exp = String(Date.now() + SESSION_HOURS * 3600000);
    return json(adminView(env, await loadSettings(env)), 200, { 'set-cookie': cookie(`${exp}.${await hmac(env, exp)}`, SESSION_HOURS * 3600) });
  }
  if (path === 'logout') return json({ ok: true }, 200, { 'set-cookie': cookie('', 0) });
  if (!await isAdmin(request, env)) return fail(401, 'กรุณาเข้าสู่ระบบ');
  const s = await loadSettings(env);
  if (path === 'settings' && request.method === 'GET') return json(adminView(env, s));

  const body = await readBody(request, 4000);
  if (!body || !Object.hasOwn(PROVIDERS, body.provider || '')) return fail(400, 'ข้อมูลไม่ถูกต้อง');
  const id = body.provider;
  if (body.key && !goodKey(body.key)) return fail(400, 'API key มีอักขระที่ใช้ไม่ได้ กรุณาคัดลอกใหม่');

  if (path === 'models') { // ทดสอบ key และดึงรายชื่อโมเดล
    const key = body.key || keyOf(env, s, id);
    if (!key) return fail(400, 'กรุณาใส่ API key');
    const r = PROVIDERS[id].models(key);
    let res;
    try { res = await fetch(r.url, { headers: r.headers }); } catch { return fail(502, 'เชื่อมต่อผู้ให้บริการ AI ไม่ได้'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = ((Array.isArray(data) ? data[0] : data) || {}).error;
      return fail(400, `key ใช้งานไม่ได้ (${(detail && detail.message) || `HTTP ${res.status}`})`);
    }
    return json({ models: PROVIDERS[id].parseModels(data).sort((a, b) => b.localeCompare(a, 'en', { numeric: true })) });
  }

  if (path === 'settings' && request.method === 'POST') {
    if (!env.SETTINGS) return fail(503, 'ยังไม่ได้ผูก KV ชื่อ SETTINGS กับ Worker');
    s.provider = id;
    s.search = body.search !== false;
    if (body.deleteKey) delete s.keys[id];
    else if (body.key) s.keys[id] = body.key;
    if (typeof body.model === 'string' && /^[\w.:-]{1,100}$/.test(body.model)) s.models[id] = body.model;
    await env.SETTINGS.put('settings', JSON.stringify(s));
    return json(adminView(env, s));
  }
  return fail(404, 'ไม่พบคำสั่งนี้');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      // รับคำสั่งจากหน้าเว็บของเราเองเท่านั้น
      if (request.method === 'POST' && request.headers.get('origin') !== url.origin) return fail(403, 'ไม่อนุญาตให้เรียกจากเว็บอื่น');
      if (url.pathname === '/api/config' && request.method === 'GET') {
        const s = await loadSettings(env);
        return json({ app: 'it-helpdesk', ready: !!keyOf(env, s, s.provider), model: modelOf(s, s.provider), search: s.search });
      }
      if (url.pathname === '/api/chat' && request.method === 'POST') return await chat(request, env);
      const m = url.pathname.match(/^\/api\/admin\/(login|logout|settings|models)$/);
      if (m && (request.method === 'POST' || (m[1] === 'settings' && request.method === 'GET'))) return await admin(request, env, m[1]);
      return fail(404, 'ไม่พบคำสั่งนี้');
    } catch (e) {
      console.error('unexpected', e && e.stack);
      return fail(500, 'เซิร์ฟเวอร์ขัดข้อง กรุณาลองใหม่');
    }
  },
};
