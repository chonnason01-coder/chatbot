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
  const scroller = $('scroller');
  // ค่าเริ่มต้นคือเล่นการเคลื่อนไหวเสมอ แม้ Windows จะปิดเอฟเฟกต์ไว้ (ปรับได้ใน config.js)
  const reduceMotion = CONFIG.animations === 'auto' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  document.documentElement.classList.toggle('still', reduceMotion);

  const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;

  function hideWelcome() {
    const w = $('welcome');
    if (w.hidden || w.classList.contains('leaving')) return;
    if (reduceMotion) { w.hidden = true; return; }
    scroller.scrollTop = 0;
    w.classList.add('leaving');
    setTimeout(() => {
      if (!w.classList.contains('leaving')) return; // กลับมาหน้าแรกแล้ว
      w.classList.remove('leaving');
      w.hidden = true;
    }, 350);
  }

  function addMessage(role) {
    hideWelcome();
    $('messages').hidden = false;
    $('newChat').hidden = false;
    const row = document.createElement('div');
    row.className = `msg ${role}`;
    row.innerHTML = `${role === 'bot' ? `<span class="logo">${icon('bot')}</span>` : ''}<div class="bubble"></div>`;
    $('messages').append(row);
    return row;
  }

  /* ---------- เลื่อนหน้าแบบนุ่มนวล ---------- */
  const Smooth = (() => {
    let current = 0;
    let target = 0;
    let running = false;
    let last = 0;
    let follow = true; // เลื่อนตามคำตอบ จนกว่าผู้ใช้จะเลื่อนขึ้น
    const max = () => scroller.scrollHeight - scroller.clientHeight;

    function step(now) {
      if (!running) return;
      const dt = Math.min(64, now - (last || now - 16));
      last = now;
      target = follow ? max() : Math.max(0, Math.min(max(), target));
      current += (target - current) * (1 - Math.pow(0.915, dt / 16.67)); // เร็วเท่ากันทุกอัตรารีเฟรช
      if (Math.abs(target - current) < 0.5) current = target;
      scroller.scrollTop = current;
      if (current === target) running = false; else requestAnimationFrame(step);
    }
    function start() {
      if (running) return;
      running = true;
      last = 0;
      current = scroller.scrollTop;
      requestAnimationFrame(step);
    }
    function release() { running = false; follow = false; }

    if (!reduceMotion && matchMedia('(pointer: fine)').matches) {
      scroller.addEventListener('wheel', (e) => {
        if (e.ctrlKey || e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
        e.preventDefault();
        const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? scroller.clientHeight : 1;
        const from = running ? target : scroller.scrollTop;
        target = Math.max(0, Math.min(max(), from + e.deltaY * unit));
        follow = e.deltaY > 0 && target >= max() - 4;
        start();
      }, { passive: false });
    }
    scroller.addEventListener('touchmove', release, { passive: true });
    scroller.addEventListener('pointerdown', (e) => { if (e.target === scroller) release(); });
    scroller.addEventListener('keydown', (e) => {
      if (/^(Page|Arrow|Home|End)/.test(e.key) || (e.key === ' ' && e.target === scroller)) release();
    });
    scroller.addEventListener('scroll', () => {
      if (!running) follow = max() - scroller.scrollTop < 60;
    }, { passive: true });

    return {
      toBottom() { follow = true; this.keep(); },
      keep() {
        if (!follow) return;
        if (reduceMotion) scroller.scrollTop = max(); else start();
      },
    };
  })();

  function updateSend() {
    const busy = !!controller;
    $('sendIcon').setAttribute('href', busy ? '#i-stop' : '#i-send');
    $('send').setAttribute('aria-label', busy ? 'หยุดตอบ' : 'ส่ง');
    $('send').classList.toggle('busy', busy);
    $('send').disabled = !busy && !$('input').value.trim();
  }

  function resizeInput() {
    const t = $('input');
    const before = t.offsetHeight;
    t.style.transition = 'none';
    t.style.height = 'auto';
    const after = t.scrollHeight;
    t.style.height = `${before}px`;
    void t.offsetHeight; // ให้เบราว์เซอร์เริ่มขยับจากความสูงเดิม
    t.style.transition = '';
    t.style.height = `${after}px`;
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
    Smooth.toBottom();

    let answer = '';
    let shown = 0;
    let last = 0;
    let frame = 0;
    let caughtUp = null;
    const draw = () => {
      frame = 0;
      shown = answer.length;
      bubble.innerHTML = markdown(answer);
      Smooth.keep();
    };
    // คำตอบมาเป็นก้อน จึงทยอยแสดงให้ไหลต่อเนื่อง
    const flow = (now) => {
      frame = 0;
      const dt = Math.min(64, now - (last || now - 16));
      last = now;
      const left = answer.length - shown;
      shown += Math.min(left, Math.max(dt * 0.12, left * (1 - Math.pow(0.92, dt / 16.67))));
      bubble.innerHTML = markdown(answer.slice(0, Math.floor(shown)));
      Smooth.keep();
      if (shown < answer.length) frame = requestAnimationFrame(flow);
      else { last = 0; if (caughtUp) caughtUp(); }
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
        if (!frame) frame = requestAnimationFrame(reduceMotion ? draw : flow);
      });
      if (frame && !reduceMotion && !document.hidden) {
        await new Promise((resolve) => {
          caughtUp = resolve;
          mine.signal.addEventListener('abort', resolve, { once: true });
          document.addEventListener('visibilitychange', resolve, { once: true });
        });
      }
      cancelAnimationFrame(frame);
      if (mine.signal.aborted) throw new DOMException('', 'AbortError');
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
        Smooth.keep();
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
    $('welcome').classList.remove('leaving');
    $('welcome').hidden = false;
    scroller.scrollTop = 0;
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
  let themeBusy = false;
  function toggleTheme() {
    if (themeBusy) return;
    const root = document.documentElement;
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    const apply = () => { root.dataset.theme = next; };
    store.set('localStorage', 'theme', next);
    if (reduceMotion || !document.startViewTransition) { apply(); return; }

    const r = $('themeBtn').getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    themeBusy = true;
    root.classList.add('vt');
    const vt = document.startViewTransition(apply);
    vt.ready.then(() => root.animate(
      { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
      { duration: 820, easing: 'cubic-bezier(.65, .05, .36, 1)', pseudoElement: '::view-transition-new(root)' },
    )).catch(() => { /* ธีมเปลี่ยนแล้ว แค่ไม่มีภาพเคลื่อนไหว */ });
    vt.finished.finally(() => { root.classList.remove('vt'); themeBusy = false; });
  }

  /* ---------- หัวเรื่องหน้าแรกจางลงเมื่อเลื่อน ---------- */
  if (!reduceMotion) {
    const heads = document.querySelectorAll('.welcome > .logo, .welcome > h2, .welcome > .lead');
    scroller.addEventListener('scroll', () => {
      if ($('welcome').hidden) return;
      const y = scroller.scrollTop;
      heads.forEach((el) => {
        el.style.opacity = Math.max(0, 1 - y / (scroller.clientHeight * 0.85));
      });
    }, { passive: true });
  }

  /* ---------- แสงตามเมาส์ ---------- */
  if (!reduceMotion && matchMedia('(pointer: fine)').matches) {
    let mx = 0, my = 0, gx = 0, gy = 0, moving = false;
    const loop = () => {
      gx += (mx - gx) * 0.14;
      gy += (my - gy) * 0.14;
      $('glow').style.transform = `translate3d(${gx - 260}px, ${gy - 260}px, 0)`;
      moving = Math.abs(mx - gx) + Math.abs(my - gy) > 0.5;
      if (moving) requestAnimationFrame(loop);
    };
    addEventListener('pointermove', (e) => {
      mx = e.clientX;
      my = e.clientY;
      if (!$('glow').classList.contains('on')) { gx = mx; gy = my; $('glow').classList.add('on'); }
      if (!moving) { moving = true; requestAnimationFrame(loop); }
    }, { passive: true });
  }

  /* ---------- เริ่มทำงาน ---------- */
  for (const [id, p] of Object.entries(PROVIDERS)) $('provider').add(new Option(p.name, id));

  for (const [i, q] of CONFIG.faq.entries()) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'card';
    b.style.setProperty('--i', i);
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
  $('themeBtn').onclick = toggleTheme;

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
  updateKeyDot();
  updateSend();
})();
