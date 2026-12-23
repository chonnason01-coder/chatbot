(function () {
  'use strict';

  const { PROVIDERS } = globalThis.HELPDESK_PROVIDERS;
  const $ = (id) => document.getElementById(id);
  let view = null;
  let run = 0;

  try { document.documentElement.dataset.theme = localStorage.getItem('helpdesk.theme') || ''; } catch { /* ใช้ค่าเริ่มต้น */ }
  if (!document.documentElement.dataset.theme) document.documentElement.dataset.theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';

  async function api(path, body) {
    let res;
    try {
      res = await fetch(`/api/admin/${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
    } catch { throw new Error('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error((data.error && data.error.message) || 'หน้านี้ใช้ได้เฉพาะบน Cloudflare'), { status: res.status });
    return data;
  }
  function say(id, text, kind) { $(id).textContent = text; $(id).className = `hint ${kind || ''}`; }

  function show(loggedIn) {
    $('login').hidden = loggedIn;
    $('panel').hidden = !loggedIn;
    $('logout').hidden = !loggedIn;
    if (!loggedIn) $('password').focus();
  }
  function onError(e, target) {
    if (e.status === 401 && target === 'status') { show(false); say('loginStatus', 'หมดเวลา กรุณาเข้าสู่ระบบอีกครั้ง', 'bad'); } else say(target, e.message, 'bad');
  }

  function setModels(id, models, selected) {
    const list = models.includes(selected) ? models : [selected, ...models];
    $('model').replaceChildren(...list.map((m) => new Option(m === PROVIDERS[id].model ? `${m} (แนะนำ)` : m, m)));
    $('model').value = selected;
  }

  function fill(id) {
    run++;
    const p = view.providers[id];
    $('provider').value = id;
    $('apiKey').value = '';
    $('apiKey').placeholder = p.key ? 'วาง key ใหม่เพื่อเปลี่ยน' : PROVIDERS[id].placeholder;
    $('keyHint').textContent = p.key ? `key ที่ใช้อยู่ ${p.key}${p.fromSecret ? ' (จาก Secret ใน Cloudflare)' : ''}` : 'ยังไม่มี key ของผู้ให้บริการนี้';
    $('deleteKey').hidden = !p.key || p.fromSecret;
    $('test').disabled = false;
    setModels(id, PROVIDERS[id].suggested, p.model);
    say('status', '');
    if (p.key) loadModels();
  }

  function render(v) {
    view = v;
    const active = v.providers[v.provider];
    $('state').textContent = active.key ? `พร้อมใช้งาน: ${PROVIDERS[v.provider].name} · ${active.model}` : 'ยังใช้งานไม่ได้: กรุณาใส่ API key';
    $('state').classList.toggle('ok', !!active.key);
    $('search').checked = v.search;
    fill(v.provider);
    show(true);
    if (!v.storage) say('status', 'ยังไม่ได้ผูก KV ชื่อ SETTINGS จึงบันทึกไม่ได้', 'bad');
  }

  async function loadModels() {
    const id = $('provider').value;
    const mine = ++run;
    $('test').disabled = true;
    say('status', 'กำลังตรวจสอบ key...');
    try {
      const { models } = await api('models', { provider: id, key: $('apiKey').value.trim() });
      if (mine !== run) return;
      let model = $('model').value;
      let changed = '';
      if (models.length && !models.includes(model)) {
        changed = ` ไม่พบ ${model} จึงเปลี่ยนโมเดลให้`;
        model = PROVIDERS[id].suggested.find((m) => models.includes(m)) || models[0];
      }
      setModels(id, models.length ? models : PROVIDERS[id].suggested, model);
      say('status', `key ใช้งานได้ เลือกได้ ${models.length} โมเดล${changed}`, 'ok');
    } catch (e) {
      if (mine === run) onError(e, 'status');
    } finally {
      if (mine === run) $('test').disabled = false;
    }
  }

  async function save(extra) {
    run++; // ผลทดสอบที่ค้างอยู่ไม่ต้องเขียนทับ
    try {
      const v = await api('settings', { provider: $('provider').value, model: $('model').value, search: $('search').checked, key: $('apiKey').value.trim(), ...extra });
      render(v);
      run++;
      $('test').disabled = false;
      say('status', `${extra ? 'ลบ key แล้ว' : 'บันทึกแล้ว'} ทุกคนที่ใช้เว็บจะเห็นผลภายในประมาณ 1 นาที`, 'ok');
    } catch (e) { onError(e, 'status'); }
  }

  for (const [id, p] of Object.entries(PROVIDERS)) $('provider').add(new Option(p.name, id));
  $('provider').onchange = () => fill($('provider').value);
  $('apiKey').onchange = () => { if ($('apiKey').value.trim()) loadModels(); };
  $('test').onclick = loadModels;
  $('panel').onsubmit = (e) => { e.preventDefault(); save(); };
  let armed = 0;
  $('deleteKey').onclick = () => {
    if (armed) { clearTimeout(armed); armed = 0; $('deleteKey').textContent = 'ลบ key'; save({ deleteKey: true, key: '' }); return; }
    $('deleteKey').textContent = 'กดอีกครั้งเพื่อลบ';
    armed = setTimeout(() => { armed = 0; $('deleteKey').textContent = 'ลบ key'; }, 3000);
  };
  $('login').onsubmit = async (e) => {
    e.preventDefault();
    say('loginStatus', 'กำลังเข้าสู่ระบบ...');
    try {
      const v = await api('login', { password: $('password').value });
      $('password').value = '';
      say('loginStatus', '');
      render(v);
    } catch (err) { onError(err, 'loginStatus'); $('password').select(); }
  };
  $('logout').onclick = async () => { await api('logout', {}).catch(() => {}); view = null; show(false); };

  api('settings').then(render, (e) => { show(false); if (e.status !== 401) say('loginStatus', e.message, 'bad'); });
})();
