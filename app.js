(function () {
  'use strict';

  const CONFIG = window.HELPDESK_CONFIG;
  const $ = (id) => document.getElementById(id);

  /* ---------- ที่เก็บข้อมูลในเบราว์เซอร์ ---------- */
  const store = {
    get(area, key) { try { return window[area].getItem('helpdesk.' + key); } catch { return null; } },
    set(area, key, value) { try { window[area].setItem('helpdesk.' + key, value); } catch { /* ใช้ค่าในหน่วยความจำแทน */ } },
    del(area, key) { try { window[area].removeItem('helpdesk.' + key); } catch { /* ไม่มีอะไรต้องลบ */ } },
  };

  /* ---------- ผู้ให้บริการ AI ---------- */
  const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
  const claudeHeaders = (key) => ({
    'x-api-key': key,
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
  });

  const PROVIDERS = {
    gemini: {
      name: 'Google Gemini', model: 'gemini-3.7-flash', placeholder: 'วาง Gemini API key',
      keyUrl: 'https://aistudio.google.com/apikey',
      models: (key) => ({ url: `${GEMINI}/models?pageSize=200`, headers: { 'x-goog-api-key': key } }),
      parseModels: (d) => (d.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => m.name.replace(/^models\//, '')),
      chat: (key, model, messages) => ({
        url: `${GEMINI}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
        headers: { 'x-goog-api-key': key },
        body: {
          systemInstruction: { parts: [{ text: CONFIG.systemPrompt }] },
          contents: messages.map((m) => ({ role: m.role === 'user' ? 'user' : 'model', parts: [{ text: m.content }] })),
        },
      }),
      parseChunk(d) {
        const c = d.candidates && d.candidates[0];
        const parts = (c && c.content && c.content.parts) || [];
        return {
          text: parts.filter((p) => p.text && !p.thought).map((p) => p.text).join(''),
          truncated: !!c && c.finishReason === 'MAX_TOKENS',
        };
      },
    },
    openai: {
      name: 'OpenAI', model: 'gpt-6.2-sol', placeholder: 'วาง OpenAI API key',
      keyUrl: 'https://platform.openai.com/api-keys',
      models: (key) => ({ url: 'https://api.openai.com/v1/models', headers: { Authorization: `Bearer ${key}` } }),
      parseModels: (d) => (d.data || []).map((m) => m.id)
        .filter((id) => /^(gpt-|o\d|chat)/.test(id) && !/audio|realtime|image|transcribe|tts|search|instruct/.test(id)),
      chat: (key, model, messages) => ({
        url: 'https://api.openai.com/v1/chat/completions',
        headers: { Authorization: `Bearer ${key}` },
        body: { model, stream: true, messages: [{ role: 'system', content: CONFIG.systemPrompt }, ...messages] },
      }),
      parseChunk(d) {
        const c = d.choices && d.choices[0];
        return { text: (c && c.delta && c.delta.content) || '', truncated: !!c && c.finish_reason === 'length' };
      },
    },
    claude: {
      name: 'Anthropic Claude', model: 'claude-haiku-5-5', placeholder: 'วาง Claude API key',
      keyUrl: 'https://platform.claude.com/settings/keys',
      models: (key) => ({ url: 'https://api.anthropic.com/v1/models?limit=100', headers: claudeHeaders(key) }),
      parseModels: (d) => (d.data || []).map((m) => m.id),
      chat: (key, model, messages) => ({
        url: 'https://api.anthropic.com/v1/messages',
        headers: claudeHeaders(key),
        body: { model, max_tokens: 4096, stream: true, system: CONFIG.systemPrompt, messages },
      }),
      parseChunk: (d) => ({
        text: d.type === 'content_block_delta' && d.delta.type === 'text_delta' ? d.delta.text : '',
        truncated: d.type === 'message_delta' && d.delta.stop_reason === 'max_tokens',
      }),
    },
  };

  /* ---------- การตั้งค่า ---------- */
  const settings = {};
  let provider = store.get('localStorage', 'provider');
  if (!Object.hasOwn(PROVIDERS, provider || '')) provider = 'gemini';
  for (const id of Object.keys(PROVIDERS)) {
    const saved = store.get('localStorage', `key.${id}`);
    settings[id] = {
      key: saved || store.get('sessionStorage', `key.${id}`) || '',
      model: store.get('localStorage', `model.${id}`) || PROVIDERS[id].model,
      remember: !!saved,
    };
  }

  function saveProvider(id, key, model, remember) {
    settings[id] = { key, model, remember };
    store.del('localStorage', `key.${id}`);
    store.del('sessionStorage', `key.${id}`);
    if (key) store.set(remember ? 'localStorage' : 'sessionStorage', `key.${id}`, key);
    store.set('localStorage', `model.${id}`, model);
    provider = id;
    store.set('localStorage', 'provider', id);
    updateKeyDot();
  }

  function updateKeyDot() {
    const ready = !!settings[provider].key;
    $('keyDot').classList.toggle('ok', ready);
    const label = ready ? `ตั้งค่า API key (ใช้ ${PROVIDERS[provider].name} อยู่)` : 'ตั้งค่า API key (ยังไม่ได้ใส่ key)';
    $('openSettings').title = label;
    $('openSettings').setAttribute('aria-label', label);
  }

  /* ---------- เรียก API ---------- */
  async function toError(res) {
    let detail = '';
    try {
      const d = await res.json();
      const e = (Array.isArray(d) ? d[0] : d).error;
      detail = (e && e.message) || '';
    } catch { /* ไม่มีรายละเอียด */ }
    let msg;
    if (res.status === 401 || res.status === 403 || /api key not valid/i.test(detail)) msg = 'API key ไม่ถูกต้องหรือไม่มีสิทธิ์ใช้งาน กรุณาตรวจสอบ key';
    else if (res.status === 404) msg = 'ไม่พบโมเดลนี้ กรุณากด "ทดสอบ key" ในหน้าตั้งค่าแล้วเลือกโมเดลอื่น';
    else if (res.status === 429) msg = 'ใช้งานเกินโควตาหรือเครดิตไม่พอ กรุณารอสักครู่หรือตรวจสอบบัญชีผู้ให้บริการ';
    else if (res.status >= 500) msg = 'ระบบของผู้ให้บริการ AI ขัดข้องชั่วคราว กรุณาลองใหม่';
    else msg = 'ผู้ให้บริการ AI ไม่รับคำขอนี้';
    return new Error(detail ? `${msg}\n(${detail})` : msg);
  }

  async function request(url, options) {
    let res;
    try {
      res = await fetch(url, options);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw new Error('เชื่อมต่อผู้ให้บริการ AI ไม่ได้ กรุณาตรวจสอบอินเทอร์เน็ต');
    }
    if (!res.ok) throw await toError(res);
    return res;
  }

  async function streamChat(messages, signal, onText) {
    const p = PROVIDERS[provider];
    const { key, model } = settings[provider];
    const req = p.chat(key, model, messages);
    const res = await request(req.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...req.headers },
      body: JSON.stringify(req.body),
      signal,
    });

    let truncated = false;
    const handleLine = (line) => {
      if (!line.startsWith('data:')) return;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') return;
      const data = JSON.parse(raw);
      if (data.error) throw new Error(`เกิดข้อผิดพลาดระหว่างตอบ\n(${data.error.message || 'ไม่ทราบสาเหตุ'})`);
      const chunk = p.parseChunk(data);
      if (chunk.truncated) truncated = true;
      if (chunk.text) onText(chunk.text);
    };

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = done ? '' : lines.pop();
      lines.forEach(handleLine);
      if (done) return { truncated };
    }
  }

  /* ---------- แปลง Markdown เป็น HTML (escape ก่อนเสมอ) ---------- */
  const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

  function inline(text) {
    return text.split(/(`[^`]+`)/).map((part) => {
      if (/^`[^`]+`$/.test(part)) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      return escapeHtml(part)
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
    }).join('');
  }

  function markdown(src) {
    const lines = src.split(/\r?\n/);
    const listRe = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/;
    const out = [];
    let para = [];
    const flush = () => { if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; };

    function list(i) {
      const first = lines[i].match(listRe);
      const indent = first[1].length;
      const ordered = /\d/.test(first[2]);
      let html = ordered ? `<ol start="${parseInt(first[2], 10)}">` : '<ul>';
      while (i < lines.length) {
        const m = lines[i].match(listRe);
        if (!m || m[1].length < indent || /\d/.test(m[2]) !== ordered) break;
        html += `<li>${inline(m[3])}`;
        i++;
        while (i < lines.length) {
          let j = i;
          while (j < lines.length && !lines[j].trim()) j++;
          if (j >= lines.length) break;
          const sub = lines[j].match(listRe);
          if (sub && (sub[1].length > indent || (sub[1].length === indent && ordered && !/\d/.test(sub[2])))) {
            const r = list(j); html += r.html; i = r.next;
          } else if (!sub && /^\s{2,}\S/.test(lines[j]) && !/^\s*```/.test(lines[j])) {
            html += `<br>${inline(lines[j].trim())}`; i = j + 1;
          } else {
            if (sub) i = j;
            break;
          }
        }
        html += '</li>';
      }
      return { html: html + (ordered ? '</ol>' : '</ul>'), next: i };
    }

    for (let i = 0; i < lines.length;) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        flush();
        const code = [];
        for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
        i++;
        out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
      } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        flush(); out.push('<hr>'); i++;
      } else if (/^#{1,6}\s+/.test(line)) {
        flush(); out.push(`<h4>${inline(line.replace(/^#+\s+/, ''))}</h4>`); i++;
      } else if (listRe.test(line)) {
        flush();
        const r = list(i);
        out.push(r.html); i = r.next;
      } else {
        if (line.trim()) para.push(line); else flush();
        i++;
      }
    }
    flush();
    return out.join('');
  }

  /* ---------- บทสนทนา ---------- */
  let history = [];
  let controller = null;
  let pending = '';

  const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;

  function addMessage(role) {
    $('welcome').hidden = true;
    $('messages').hidden = false;
    $('newChat').hidden = false;
    const row = document.createElement('div');
    row.className = `msg ${role}`;
    row.innerHTML = `${role === 'bot' ? `<span class="logo">${icon('bot')}</span>` : ''}<div class="bubble"></div>`;
    $('messages').append(row);
    return row;
  }

  const scroller = $('scroller');
  const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
  const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; };

  function updateSend() {
    const busy = !!controller;
    $('sendIcon').setAttribute('href', busy ? '#i-stop' : '#i-send');
    $('send').setAttribute('aria-label', busy ? 'หยุดตอบ' : 'ส่ง');
    $('send').disabled = !busy && !$('input').value.trim();
  }

  function resizeInput() {
    const t = $('input');
    t.style.height = 'auto';
    t.style.height = `${t.scrollHeight}px`;
  }

  function send(text) {
    text = text.trim();
    if (!text || controller) return;
    if (!settings[provider].key) {
      pending = text;
      openSettings('กรุณาใส่ API key ก่อนเริ่มถาม เมื่อบันทึกแล้วคำถามจะถูกส่งให้อัตโนมัติ');
      return;
    }
    // ข้อความที่ส่งไม่สำเร็จก่อนหน้านี้ยังไม่มีคำตอบ จึงไม่ส่งซ้ำ
    if (history.length && history[history.length - 1].role === 'user') history.pop();
    document.querySelectorAll('.msg.error button').forEach((b) => b.remove());
    if ($('input').value.trim() === text) { $('input').value = ''; resizeInput(); }
    addMessage('user').querySelector('.bubble').textContent = text;
    history.push({ role: 'user', content: text });
    respond();
  }

  async function respond() {
    const mine = new AbortController();
    controller = mine;
    updateSend();
    const row = addMessage('bot');
    const bubble = row.querySelector('.bubble');
    bubble.innerHTML = '<span class="typing" role="img" aria-label="กำลังพิมพ์คำตอบ"><i></i><i></i><i></i></span>';
    toBottom();

    let answer = '';
    let frame = 0;
    const draw = () => {
      frame = 0;
      const stick = nearBottom();
      bubble.innerHTML = markdown(answer);
      if (stick) toBottom();
    };
    const note = (text) => {
      const p = document.createElement('p');
      p.className = 'note';
      p.textContent = text;
      bubble.append(p);
    };
    const showError = (message) => {
      row.classList.add('error');
      if (!answer) bubble.innerHTML = '';
      const p = document.createElement('p');
      p.style.whiteSpace = 'pre-wrap';
      p.textContent = message;
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'secondary';
      retry.textContent = 'ลองใหม่';
      retry.onclick = () => {
        if (controller) return;
        if (!settings[provider].key) { openSettings(); return; }
        row.remove();
        respond();
      };
      bubble.append(p, retry);
    };

    try {
      const { truncated } = await streamChat(history.slice(), mine.signal, (t) => {
        answer += t;
        if (!frame) frame = requestAnimationFrame(draw);
      });
      cancelAnimationFrame(frame);
      if (mine.signal.aborted) return;
      if (!answer.trim()) throw new Error('โมเดลไม่ได้ส่งคำตอบกลับมา กรุณาลองถามใหม่');
      draw();
      if (truncated) note('คำตอบยาวเกินกำหนดจึงถูกตัด พิมพ์ "ต่อ" เพื่อให้ตอบต่อได้');
      history.push({ role: 'assistant', content: answer });
    } catch (e) {
      cancelAnimationFrame(frame);
      if (controller !== mine) return; // เริ่มแชตใหม่ไปแล้ว
      if (answer) draw();
      if (e.name === 'AbortError') {
        if (answer) history.push({ role: 'assistant', content: answer });
        else bubble.innerHTML = '';
        note('หยุดการตอบแล้ว');
      } else {
        showError(e.message);
      }
    } finally {
      if (controller === mine) {
        controller = null;
        updateSend();
        if (nearBottom()) toBottom();
      }
    }
  }

  function newChat() {
    const running = controller;
    controller = null;
    if (running) running.abort();
    history = [];
    $('messages').innerHTML = '';
    $('messages').hidden = true;
    $('welcome').hidden = false;
    $('newChat').hidden = true;
    updateSend();
    $('input').focus();
  }

  /* ---------- หน้าต่างตั้งค่า ---------- */
  const DEFAULT_STATUS = $('status').textContent;
  let testId = 0;

  function setStatus(text, kind) {
    $('status').textContent = text;
    $('status').className = `hint ${kind || ''}`;
  }

  function fillSettings(id) {
    testId++;
    const p = PROVIDERS[id];
    const s = settings[id];
    $('provider').value = id;
    $('apiKey').value = s.key;
    $('apiKey').placeholder = p.placeholder;
    $('apiKey').type = 'password';
    $('model').value = s.model;
    $('remember').checked = s.remember;
    $('keyLink').href = p.keyUrl;
    $('keyLink').textContent = `ขอ API key ของ ${p.name}`;
    $('modelList').innerHTML = '';
    $('testKey').disabled = false;
    setStatus(DEFAULT_STATUS);
  }

  function openSettings(message) {
    fillSettings(provider);
    if (message) setStatus(message, 'bad');
    $('settings').showModal();
    $('apiKey').focus();
  }

  async function testKey() {
    const id = $('provider').value;
    const key = $('apiKey').value.trim();
    if (!key) { setStatus('กรุณาใส่ API key', 'bad'); return; }
    const run = ++testId;
    $('testKey').disabled = true;
    setStatus('กำลังตรวจสอบ...');
    try {
      const req = PROVIDERS[id].models(key);
      const res = await request(req.url, { headers: req.headers });
      const models = PROVIDERS[id].parseModels(await res.json()).sort();
      if (run !== testId) return;
      $('modelList').replaceChildren(...models.map((m) => new Option(m, m)));
      const model = $('model').value.trim();
      if (models.length && !models.includes(model)) setStatus(`key ใช้งานได้ แต่ไม่พบโมเดล "${model}" ลบชื่อในช่องโมเดลแล้วเลือกจากรายการ`, 'bad');
      else setStatus(`key ใช้งานได้ พบ ${models.length} โมเดล`, 'ok');
    } catch (e) {
      if (run === testId) setStatus(e.message, 'bad');
    } finally {
      if (run === testId) $('testKey').disabled = false;
    }
  }

  /* ---------- หน้าต่างติดต่อฝ่าย IT ---------- */
  function buildContact() {
    const labels = { phone: 'โทรศัพท์', email: 'อีเมล', line: 'LINE', location: 'สถานที่', hours: 'เวลาทำการ' };
    const rows = Object.keys(labels).filter((k) => CONFIG.contact[k]);
    if (!rows.length) {
      $('contactBody').innerHTML = '<p>ยังไม่ได้ใส่ช่องทางติดต่อของฝ่าย IT</p><p class="hint">ผู้ดูแลเว็บใส่ข้อมูลได้ที่ส่วน contact ในไฟล์ config.js</p>';
      return;
    }
    const dl = document.createElement('dl');
    for (const k of rows) {
      const value = String(CONFIG.contact[k]);
      const dt = document.createElement('dt');
      const dd = document.createElement('dd');
      dt.textContent = labels[k];
      if (k === 'phone' || k === 'email') {
        const a = document.createElement('a');
        a.href = k === 'phone' ? `tel:${value.replace(/[^\d+]/g, '')}` : `mailto:${value}`;
        a.textContent = value;
        dd.append(a);
      } else dd.textContent = value;
      dl.append(dt, dd);
    }
    $('contactBody').append(dl);
  }

  /* ---------- ธีม ---------- */
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    $('themeIcon').setAttribute('href', theme === 'dark' ? '#i-sun' : '#i-moon');
  }

  /* ---------- เริ่มทำงาน ---------- */
  for (const [id, p] of Object.entries(PROVIDERS)) $('provider').add(new Option(p.name, id));

  for (const q of CONFIG.faq) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'card';
    b.style.setProperty('--c', `var(--${q.color})`);
    b.innerHTML = `<span class="tile">${icon(q.icon)}</span><span class="txt"><b></b><small></small></span>${icon('arrow')}`;
    b.querySelector('b').textContent = q.title;
    b.querySelector('small').textContent = q.category;
    b.onclick = () => send(q.prompt);
    $('faq').append(b);
  }

  $('form').onsubmit = (e) => {
    e.preventDefault();
    if (controller) controller.abort(); else send($('input').value);
  };
  $('input').oninput = () => { resizeInput(); updateSend(); };
  $('input').onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!controller) send($('input').value);
    }
  };

  $('newChat').onclick = newChat;
  $('openContact').onclick = () => $('contact').showModal();
  $('openSettings').onclick = () => openSettings();
  $('themeBtn').onclick = () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    store.set('localStorage', 'theme', next);
    applyTheme(next);
  };

  $('provider').onchange = (e) => fillSettings(e.target.value);
  $('toggleKey').onclick = () => { $('apiKey').type = $('apiKey').type === 'password' ? 'text' : 'password'; };
  $('testKey').onclick = testKey;
  $('clearKey').onclick = () => {
    const id = $('provider').value;
    settings[id].key = '';
    settings[id].remember = false;
    store.del('localStorage', `key.${id}`);
    store.del('sessionStorage', `key.${id}`);
    fillSettings(id);
    updateKeyDot();
    setStatus('ลบ key แล้ว', 'ok');
  };
  $('settingsForm').onsubmit = (e) => {
    e.preventDefault();
    const id = $('provider').value;
    const key = $('apiKey').value.trim();
    if (!key) { setStatus('กรุณาใส่ API key', 'bad'); $('apiKey').focus(); return; }
    if (/[^\x21-\x7e]/.test(key)) { setStatus('API key มีอักขระที่ใช้ไม่ได้ กรุณาคัดลอกใหม่', 'bad'); $('apiKey').focus(); return; }
    saveProvider(id, key, $('model').value.trim() || PROVIDERS[id].model, $('remember').checked);
    const text = pending;
    $('settings').close();
    if (text) send(text);
  };
  $('settings').onclose = () => { pending = ''; testId++; $('apiKey').value = ''; };

  document.querySelectorAll('dialog').forEach((d) => {
    d.querySelector('[data-close]').onclick = () => d.close();
  });

  buildContact();
  applyTheme(document.documentElement.dataset.theme);
  updateKeyDot();
  updateSend();
})();
