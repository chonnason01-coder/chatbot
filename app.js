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

  const systemPrompt = (search) => (search && CONFIG.searchPrompt ? `${CONFIG.systemPrompt}\n\n${CONFIG.searchPrompt}` : CONFIG.systemPrompt);

  /* แหล่งอ้างอิงจากผลค้นเว็บ: คืนเลขลำดับ หรือ 0 ถ้าลิงก์ใช้ไม่ได้ */
  function addSource(out, url, title, snippet) {
    let clean;
    try { clean = new URL(url); } catch { return 0; }
    if (!/^https?:$/.test(clean.protocol)) return 0;
    const href = clean.href.replace(/\(/g, '%28').replace(/\)/g, '%29');
    let i = out.sources.findIndex((s) => s.url === href);
    if (i < 0) i = out.sources.push({ url: href, title: String(title || clean.hostname).slice(0, 200), snippet: String(snippet || '').replace(/[*`#]/g, '').slice(0, 160) }) - 1;
    return i + 1;
  }
  const citeMark = (out, n) => `[${n}](${out.sources[n - 1].url})`;
  const stripCites = (text) => text.replace(/\[\d+\]\(https?:[^)\s]*\)/g, '');

  const PROVIDERS = {
    gemini: {
      name: 'Google Gemini', model: 'gemini-3.5-flash-lite',
      suggested: ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.1-flash-lite', 'gemini-4-argon'],
      placeholder: 'วาง Gemini API key',
      keyUrl: 'https://aistudio.google.com/apikey',
      models: (key) => ({ url: `${GEMINI}/models?pageSize=200`, headers: { 'x-goog-api-key': key } }),
      parseModels: (d) => (d.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => m.name.replace(/^models\//, ''))
        .filter((id) => /^gemini-/.test(id) && !/tts|image|live|audio|embedding|robotics|computer-use|transcribe|translate|omni/.test(id)),
      chat: (key, model, messages, search) => ({
        url: `${GEMINI}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
        headers: { 'x-goog-api-key': key },
        body: {
          systemInstruction: { parts: [{ text: systemPrompt(search) }] },
          ...(search && { tools: [{ google_search: {} }] }),
          contents: messages.map((m) => ({ role: m.role === 'user' ? 'user' : 'model', parts: [{ text: m.content }] })),
        },
      }),
      parseChunk(d, out) {
        const c = d.candidates && d.candidates[0];
        const g = c && c.groundingMetadata;
        if (g && g.groundingChunks && g.groundingChunks.length) out.grounding = g;
        if (g && g.searchEntryPoint && g.searchEntryPoint.renderedContent) out.suggest = g.searchEntryPoint.renderedContent;
        const parts = (c && c.content && c.content.parts) || [];
        return {
          text: parts.filter((p) => p.text && !p.thought).map((p) => p.text).join(''),
          truncated: !!c && c.finishReason === 'MAX_TOKENS',
        };
      },
      // Gemini ส่งแหล่งอ้างอิงมาท้ายสุด จึงแทรกเลขลงในข้อความทีหลัง
      finish(answer, out) {
        const g = out.grounding;
        if (!g) return answer;
        const uses = new Map();
        const supports = (g.groundingSupports || []).filter((s) => s.segment && s.segment.text && s.groundingChunkIndices);
        for (const s of supports) {
          for (const i of s.groundingChunkIndices) {
            if (!uses.has(i)) uses.set(i, { count: 0, snippet: s.segment.text });
            uses.get(i).count++;
          }
        }
        // แหล่งที่ถูกอ้างถึงมากที่สุดอยู่อันดับแรก
        const order = uses.size
          ? [...uses.keys()].sort((a, b) => uses.get(b).count - uses.get(a).count || a - b)
          : g.groundingChunks.map((_, i) => i).slice(0, 5);
        const number = new Map();
        for (const i of order) {
          const web = (g.groundingChunks[i] || {}).web;
          const n = web && addSource(out, web.uri, web.title, uses.has(i) ? uses.get(i).snippet : '');
          if (n) number.set(i, n);
        }
        const inserts = new Map();
        let from = 0;
        for (const s of supports) {
          let at = answer.indexOf(s.segment.text, from);
          if (at < 0) at = answer.indexOf(s.segment.text);
          if (at < 0) continue;
          from = at;
          const end = at + s.segment.text.length;
          const before = answer.slice(0, end);
          const line = before.slice(before.lastIndexOf('\n') + 1);
          if (before.split('```').length % 2 === 0 || line.split('`').length % 2 === 0) continue; // อยู่ในโค้ด
          const set = inserts.get(end) || new Set();
          s.groundingChunkIndices.forEach((i) => { if (number.has(i)) set.add(number.get(i)); });
          inserts.set(end, set);
        }
        let text = answer;
        for (const [end, set] of [...inserts].sort((a, b) => b[0] - a[0])) {
          text = text.slice(0, end) + [...set].sort((a, b) => a - b).map((n) => citeMark(out, n)).join('') + text.slice(end);
        }
        return text;
      },
    },
    openai: {
      name: 'OpenAI', model: 'gpt-6.2-sol',
      suggested: ['gpt-6.2-sol', 'gpt-6.2-astra'],
      placeholder: 'วาง OpenAI API key',
      keyUrl: 'https://platform.openai.com/api-keys',
      models: (key) => ({ url: 'https://api.openai.com/v1/models', headers: { Authorization: `Bearer ${key}` } }),
      parseModels: (d) => (d.data || []).map((m) => m.id)
        .filter((id) => /^(gpt-|o\d|chat)/.test(id) && !/audio|realtime|image|transcribe|tts|search|instruct/.test(id)),
      chat: (key, model, messages, search) => ({
        url: 'https://api.openai.com/v1/responses',
        headers: { Authorization: `Bearer ${key}` },
        body: {
          model, stream: true, store: false, instructions: systemPrompt(search), input: messages,
          ...(search && { tools: [{ type: 'web_search' }] }),
        },
      }),
      parseChunk(d, out) {
        if (d.type === 'error') throw new Error(`เกิดข้อผิดพลาดระหว่างตอบ\n(${d.message || 'ไม่ทราบสาเหตุ'})`);
        if (d.type === 'response.failed') throw new Error(`เกิดข้อผิดพลาดระหว่างตอบ\n(${(d.response.error || {}).message || 'ไม่ทราบสาเหตุ'})`);
        if (d.type === 'response.output_text.annotation.added' && d.annotation.type === 'url_citation') addSource(out, d.annotation.url, d.annotation.title);
        return {
          text: d.type === 'response.output_text.delta' || d.type === 'response.refusal.delta' ? d.delta : '',
          truncated: d.type === 'response.incomplete',
        };
      },
    },
    claude: {
      name: 'Anthropic Claude', model: 'claude-haiku-5-5',
      suggested: ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6'],
      placeholder: 'วาง Claude API key',
      keyUrl: 'https://platform.claude.com/settings/keys',
      models: (key) => ({ url: 'https://api.anthropic.com/v1/models?limit=100', headers: claudeHeaders(key) }),
      parseModels: (d) => (d.data || []).map((m) => m.id),
      chat: (key, model, messages, search) => ({
        url: 'https://api.anthropic.com/v1/messages',
        headers: claudeHeaders(key),
        body: {
          model, max_tokens: 4096, stream: true, system: systemPrompt(search), messages,
          ...(search && { tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }] }),
        },
      }),
      parseChunk(d, out) {
        let text = '';
        if (d.type === 'content_block_start') {
          out.cites = new Set();
          if (d.content_block.type === 'server_tool_use' && out.hasText) text = '\n\n';
        } else if (d.type === 'content_block_delta' && d.delta.type === 'text_delta') {
          text = d.delta.text;
          out.hasText = true;
        } else if (d.type === 'content_block_delta' && d.delta.type === 'citations_delta') {
          const n = addSource(out, d.delta.citation.url, d.delta.citation.title);
          if (n) out.cites.add(n);
        } else if (d.type === 'content_block_stop' && out.cites) {
          text = [...out.cites].map((n) => citeMark(out, n)).join('');
          out.cites = null;
        }
        return { text, truncated: d.type === 'message_delta' && /^(max_tokens|pause_turn)$/.test(d.delta.stop_reason || '') };
      },
    },
  };

  /* ---------- การตั้งค่า ---------- */
  // รุ่นนี้เคยเป็นค่าเริ่มต้นและเปลี่ยนไม่ได้ จึงย้ายไปใช้ค่าเริ่มต้นใหม่ที่ตอบเร็วกว่า
  if (store.get('localStorage', 'model.gemini') === 'gemini-3.7-flash') store.del('localStorage', 'model.gemini');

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
    else if (res.status === 404) msg = 'ไม่พบโมเดลนี้ กรุณากด "ทดสอบ key" ในหน้าตั้งค่าแล้วเลือกโมเดลอื่นจากรายการ';
    else if (res.status === 429) msg = 'ใช้งานเกินโควตาหรือเครดิตไม่พอ กรุณารอสักครู่หรือตรวจสอบบัญชีผู้ให้บริการ';
    else if (res.status >= 500) msg = 'ระบบของผู้ให้บริการ AI ขัดข้องชั่วคราว กรุณาลองใหม่';
    else msg = 'ผู้ให้บริการ AI ไม่รับคำขอนี้';
    return Object.assign(new Error(detail ? `${msg}\n(${detail})` : msg), { status: res.status });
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

  async function streamChat(messages, signal, out, onText, onData) {
    const p = PROVIDERS[provider];
    const { key, model } = settings[provider];
    const plain = messages.map((m) => ({ role: m.role, content: stripCites(m.content) }));
    const call = (search) => {
      const req = p.chat(key, model, plain, search);
      return request(req.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...req.headers },
        body: JSON.stringify(req.body),
        signal,
      });
    };
    let res;
    try {
      res = await call(webSearch);
    } catch (e) {
      // บางโมเดลหรือบางบัญชีค้นเว็บไม่ได้ ให้ตอบแบบไม่ค้นแทน
      if (!webSearch || ![400, 403, 429].includes(e.status)) throw e;
      res = await call(false);
      out.searchFailed = true;
    }

    let truncated = false;
    const handleLine = (line) => {
      if (!line.startsWith('data:')) return;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') return;
      const data = JSON.parse(raw);
      if (data.error) throw new Error(`เกิดข้อผิดพลาดระหว่างตอบ\n(${data.error.message || 'ไม่ทราบสาเหตุ'})`);
      const chunk = p.parseChunk(data, out);
      if (chunk.truncated) truncated = true;
      if (chunk.text) onText(chunk.text);
    };

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      onData();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = done ? '' : lines.pop();
      lines.forEach(handleLine);
      if (done) return { truncated, finish: (answer) => (p.finish ? p.finish(answer, out) : answer) };
    }
  }

  /* ---------- แปลง Markdown เป็น HTML (escape ก่อนเสมอ) ---------- */
  const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

  function inline(text) {
    return text.split(/(`[^`]+`)/).map((part) => {
      if (/^`[^`]+`$/.test(part)) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      return escapeHtml(part)
        .replace(/\[([^\]]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g, (_, label, url) => `<a${/^\d+$/.test(label) ? ' class="cite"' : ''} href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`)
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

  /* ---------- การ์ดลิงก์ท้ายคำตอบ ---------- */
  function showSources(bubble, m) {
    const sources = (Array.isArray(m.sources) ? m.sources : []).filter((s) => s && /^https?:\/\//.test(s.url));
    if (sources.length) {
      const box = document.createElement('section');
      box.className = 'sources';
      box.innerHTML = '<h3>ลิงก์ที่เกี่ยวข้อง</h3><ol></ol>';
      sources.forEach((s, i) => {
        const a = document.createElement('a');
        a.className = 'source';
        a.href = s.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.innerHTML = '<b></b><span><strong></strong><small></small></span>';
        a.querySelector('b').textContent = i + 1;
        a.querySelector('strong').textContent = s.title;
        a.querySelector('small').textContent = s.snippet || new URL(s.url).hostname.replace(/^www\./, '');
        const li = document.createElement('li');
        li.append(a);
        box.querySelector('ol').append(li);
      });
      bubble.append(box);
    }
    if (m.suggest) { // Google กำหนดให้แสดงคำค้นแนะนำ จึงแสดงในกรอบแยกที่รันสคริปต์ไม่ได้
      const f = document.createElement('iframe');
      f.className = 'suggest';
      f.title = 'คำค้นแนะนำจาก Google';
      f.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
      f.srcdoc = `<base target="_blank"><style>body{margin:0}</style>${m.suggest}`;
      bubble.append(f);
    }
  }

  /* ---------- บทสนทนา ---------- */
  let chat = null; // แชตที่เปิดอยู่ (null = หน้าแรก)
  let controller = null;
  let pending = '';
  let webSearch = store.get('localStorage', 'webSearch') !== 'off';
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
    if (!chat) chat = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, title: text.replace(/\s+/g, ' ').slice(0, 80), messages: [] };
    const last = chat.messages[chat.messages.length - 1];
    if (last && last.role === 'user') chat.messages.pop();
    document.querySelectorAll('.msg.error button').forEach((b) => b.remove());
    if ($('input').value.trim() === text) { $('input').value = ''; resizeInput(); }
    addMessage('user').querySelector('.bubble').textContent = text;
    chat.messages.push({ role: 'user', content: text });
    Chats.save(chat);
    respond();
  }

  function showRetry(row, message) {
    row.classList.add('error');
    const p = document.createElement('p');
    p.style.whiteSpace = 'pre-wrap';
    p.textContent = message;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'secondary';
    retry.textContent = 'ลองใหม่';
    retry.onclick = () => {
      if (controller) return;
      if (!settings[provider].key) { openSettings('กรุณาใส่ API key ก่อน'); return; }
      row.remove();
      respond();
    };
    row.querySelector('.bubble').append(p, retry);
  }

  const TIMEOUT = 60; // วินาทีที่รอได้เมื่อไม่มีข้อมูลเข้ามาเลย

  async function respond() {
    const mine = new AbortController();
    const myChat = chat;
    const out = { sources: [] }; // แหล่งอ้างอิงที่ได้ระหว่างตอบ
    const searching = webSearch;
    const saveAnswer = (text) => {
      const m = { role: 'assistant', content: text };
      if (out.sources.length) m.sources = out.sources;
      if (out.suggest) m.suggest = out.suggest;
      myChat.messages.push(m);
      Chats.save(myChat);
      return m;
    };
    controller = mine;
    updateSend();
    const row = addMessage('bot');
    const bubble = row.querySelector('.bubble');
    bubble.innerHTML = '<span class="typing" role="img" aria-label="กำลังพิมพ์คำตอบ"><i></i><i></i><i></i></span><span class="wait"></span>';
    const waitLabel = bubble.querySelector('.wait');
    const started = Date.now();
    let lastData = started;
    let timedOut = false;
    const watchdog = setInterval(() => {
      const waited = Math.round((Date.now() - started) / 1000);
      if (waited >= (searching ? 1 : 4)) waitLabel.textContent = searching ? `กำลังค้นเว็บและเรียบเรียงคำตอบ (${waited} วินาที)` : `กำลังรอ ${settings[provider].model} (${waited} วินาที)`;
      if (Date.now() - lastData > TIMEOUT * 1000) { timedOut = true; mine.abort(); }
    }, 1000);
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
      bubble.innerHTML = markdown(answer.slice(0, Math.floor(shown)).replace(/\[[^\]\n]*(\]\([^)\n]*)?$/, '')); // ซ่อนลิงก์ที่ยังมาไม่ครบ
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
      if (!answer) bubble.innerHTML = '';
      showRetry(row, message);
    };

    try {
      const { truncated, finish } = await streamChat(myChat.messages, mine.signal, out, (t) => {
        answer += t;
        if (!frame) frame = requestAnimationFrame(reduceMotion ? draw : flow);
      }, () => { lastData = Date.now(); });
      clearInterval(watchdog);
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
      answer = finish(answer);
      draw();
      showSources(bubble, saveAnswer(answer));
      if (truncated) note('คำตอบยาวเกินกำหนดจึงถูกตัด พิมพ์ "ต่อ" เพื่อให้ตอบต่อได้');
      if (out.searchFailed) note('โมเดลหรือบัญชีนี้ค้นเว็บไม่ได้ในขณะนี้ คำตอบนี้จึงมาจากความรู้ทั่วไปและไม่มีลิงก์');
    } catch (e) {
      cancelAnimationFrame(frame);
      if (controller !== mine) { // เปลี่ยนไปแชตอื่นแล้ว เก็บส่วนที่ตอบมาไว้
        if (answer) saveAnswer(answer);
        return;
      }
      if (answer) draw();
      if (timedOut) {
        showError(`${settings[provider].model} ไม่ตอบภายใน ${TIMEOUT} วินาที กรุณาลองใหม่ หรือเปลี่ยนเป็นโมเดลที่เร็วกว่า เช่น รุ่น Flash-Lite, mini หรือ Haiku ที่ปุ่มรูปกุญแจ`);
      } else if (e.name === 'AbortError') {
        if (answer) showSources(bubble, saveAnswer(answer));
        else bubble.innerHTML = '';
        note('หยุดการตอบแล้ว');
      } else {
        showError(e.message);
      }
    } finally {
      clearInterval(watchdog);
      if (controller === mine) {
        controller = null;
        updateSend();
        Smooth.keep();
      }
    }
  }

  function leaveChat() {
    const running = controller;
    controller = null;
    if (running) running.abort();
    $('messages').innerHTML = '';
    updateSend();
  }

  function openChat(id) {
    closeDrawer();
    if (chat && chat.id === id) return;
    const found = Chats.all().find((c) => c.id === id);
    if (!found) { Chats.render(); return; }
    leaveChat();
    chat = found;
    for (const m of chat.messages) {
      const bubble = addMessage(m.role === 'user' ? 'user' : 'bot').querySelector('.bubble');
      if (m.role === 'user') bubble.textContent = m.content;
      else { bubble.innerHTML = markdown(m.content); showSources(bubble, m); }
    }
    const last = chat.messages[chat.messages.length - 1];
    if (last && last.role === 'user') showRetry(addMessage('bot'), 'คำถามนี้ยังไม่ได้รับคำตอบ');
    scroller.scrollTop = scroller.scrollHeight;
    Smooth.toBottom();
    Chats.render();
  }

  function newChat() {
    closeDrawer();
    leaveChat();
    chat = null;
    Chats.render();
    $('messages').hidden = true;
    $('welcome').classList.remove('leaving');
    $('welcome').hidden = false;
    scroller.scrollTop = 0;
    $('newChat').hidden = true;
    $('input').focus();
  }

  /* ---------- ประวัติแชต (เก็บในเบราว์เซอร์นี้) ---------- */
  const Chats = (() => {
    const KEY = 'helpdesk.chats';
    const LIMIT = 100;
    const deleted = new Set();
    let memory = []; // ใช้เมื่อเบราว์เซอร์ไม่ให้เก็บข้อมูล
    let known = new Set();

    const valid = (c) => c && typeof c.id === 'string' && typeof c.title === 'string' && Array.isArray(c.messages)
      && c.messages.every((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string');

    function all() {
      try {
        const raw = localStorage.getItem(KEY);
        if (raw) return JSON.parse(raw).filter(valid);
      } catch { /* ใช้หน่วยความจำแทน */ }
      return memory;
    }

    function write(list) {
      memory = list;
      for (let n = list.length; n >= 0; n--) { // พื้นที่เต็ม: ตัดแชตเก่าสุดออกทีละอัน
        try {
          if (n) localStorage.setItem(KEY, JSON.stringify(list.slice(0, n))); else localStorage.removeItem(KEY);
          return;
        } catch { /* ลองให้น้อยลง */ }
      }
    }

    // ปุ่มลบต้องกดสองครั้ง กันกดพลาด
    function confirmClick(button, armedText, action) {
      const original = button.innerHTML;
      let timer = 0;
      button.onclick = () => {
        if (timer) { clearTimeout(timer); timer = 0; button.innerHTML = original; button.classList.remove('armed'); action(); return; }
        button.textContent = armedText;
        button.classList.add('armed');
        timer = setTimeout(() => { timer = 0; button.innerHTML = original; button.classList.remove('armed'); }, 3000);
      };
    }

    function groupName(time) {
      const today = new Date().setHours(0, 0, 0, 0);
      const day = new Date(time).setHours(0, 0, 0, 0);
      const diff = Math.round((today - day) / 86400000);
      return diff <= 0 ? 'วันนี้' : diff === 1 ? 'เมื่อวาน' : diff <= 7 ? '7 วันที่ผ่านมา' : 'ก่อนหน้านี้';
    }

    function render() {
      const list = all();
      const box = $('chatList');
      const top = box.scrollTop;
      box.innerHTML = '';
      $('clearChats').hidden = !list.length;
      if (!list.length) box.innerHTML = '<p class="empty">ยังไม่มีประวัติแชต</p>';
      let group = '';
      for (const c of list) {
        const name = groupName(c.updated);
        if (name !== group) {
          group = name;
          const h = document.createElement('h2');
          h.textContent = name;
          box.append(h);
        }
        const active = !!chat && chat.id === c.id;
        const item = document.createElement('div');
        item.className = `chat-item${active ? ' active' : ''}${known.has(c.id) ? '' : ' fresh'}`;
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'open';
        open.textContent = c.title;
        open.title = c.title;
        if (active) open.setAttribute('aria-current', 'true');
        open.onclick = () => openChat(c.id);
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'del';
        del.setAttribute('aria-label', `ลบแชต ${c.title}`);
        del.innerHTML = icon('trash');
        confirmClick(del, 'ลบ?', () => remove(c.id));
        item.append(open, del);
        box.append(item);
      }
      known = new Set(list.map((c) => c.id));
      box.scrollTop = top;
    }

    function save(c) {
      if (deleted.has(c.id)) return;
      c.updated = Date.now();
      write([c, ...all().filter((x) => x.id !== c.id)].slice(0, LIMIT));
      render();
    }

    function remove(id) {
      deleted.add(id);
      write(all().filter((c) => c.id !== id));
      if (chat && chat.id === id) newChat(); else render();
    }

    confirmClick($('clearChats'), 'กดอีกครั้งเพื่อลบทั้งหมด', () => {
      all().forEach((c) => deleted.add(c.id));
      if (chat) deleted.add(chat.id);
      write([]);
      newChat();
    });
    addEventListener('storage', (e) => { if (e.key === KEY || e.key === null) render(); }); // เปิดหลายแท็บ

    return { all, save, render };
  })();

  /* ---------- แถบด้านซ้าย ---------- */
  const isDrawer = matchMedia('(max-width: 900px)');
  function setSidebar(open) {
    document.documentElement.classList.toggle('side-open', open);
    $('sidebar').inert = !open;
    $('toggleSide').setAttribute('aria-expanded', String(open));
  }
  function closeDrawer() { if (isDrawer.matches) setSidebar(false); }
  isDrawer.addEventListener('change', () => setSidebar(!isDrawer.matches && store.get('localStorage', 'sidebar') !== 'closed'));

  /* ---------- หน้าต่างตั้งค่า ---------- */
  const DEFAULT_STATUS = $('status').textContent;
  let testId = 0;

  function setStatus(text, kind) {
    $('status').textContent = text;
    $('status').className = `hint ${kind || ''}`;
  }

  function setModels(id, models, selected) {
    const list = models.slice();
    if (selected && !list.includes(selected)) list.unshift(selected);
    $('model').replaceChildren(...list.map((m) => new Option(m === PROVIDERS[id].model ? `${m} (แนะนำ)` : m, m)));
    $('model').value = selected;
  }

  function fillSettings(id) {
    testId++;
    const p = PROVIDERS[id];
    const s = settings[id];
    $('provider').value = id;
    $('apiKey').value = s.key;
    $('apiKey').placeholder = p.placeholder;
    $('apiKey').type = 'password';
    setModels(id, p.suggested, s.model);
    $('remember').checked = s.remember;
    $('keyLink').href = p.keyUrl;
    $('keyLink').textContent = `ขอ API key ของ ${p.name}`;
    $('testKey').disabled = false;
    setStatus(DEFAULT_STATUS);
    if (s.key) testKey();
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
      const models = PROVIDERS[id].parseModels(await res.json())
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true })); // รุ่นใหม่อยู่บน
      if (run !== testId) return;
      let model = $('model').value;
      let changed = '';
      if (models.length && !models.includes(model)) {
        changed = ` ไม่พบ ${model} จึงเปลี่ยนโมเดลให้`;
        model = [PROVIDERS[id].model, ...PROVIDERS[id].suggested].find((m) => models.includes(m)) || models[0];
      }
      setModels(id, models.length ? models : PROVIDERS[id].suggested, model);
      setStatus(`key ใช้งานได้ เลือกได้ ${models.length} โมเดล${changed}`, 'ok');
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

  function showWebToggle() {
    $('webToggle').setAttribute('aria-pressed', String(webSearch));
    $('webToggle').title = webSearch ? 'ค้นเว็บและแนบลิงก์: เปิด' : 'ค้นเว็บและแนบลิงก์: ปิด';
    $('webToggle').setAttribute('aria-label', 'ค้นเว็บและแนบลิงก์');
  }
  $('webToggle').onclick = () => {
    webSearch = !webSearch;
    store.set('localStorage', 'webSearch', webSearch ? 'on' : 'off');
    showWebToggle();
  };
  showWebToggle();
  $('newChat').onclick = newChat;
  $('sideNew').onclick = newChat;
  $('sideShade').onclick = closeDrawer;
  $('toggleSide').onclick = () => {
    const open = !document.documentElement.classList.contains('side-open');
    setSidebar(open);
    if (!isDrawer.matches) store.set('localStorage', 'sidebar', open ? 'open' : 'closed');
  };
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !document.querySelector('dialog[open]')) closeDrawer();
  });
  $('openContact').onclick = () => $('contact').showModal();
  $('openSettings').onclick = () => openSettings();
  $('themeBtn').onclick = toggleTheme;

  $('provider').onchange = (e) => fillSettings(e.target.value);
  $('toggleKey').onclick = () => { $('apiKey').type = $('apiKey').type === 'password' ? 'text' : 'password'; };
  $('testKey').onclick = testKey;
  $('apiKey').onchange = () => { if ($('apiKey').value.trim()) testKey(); };
  $('apiKey').onpaste = () => setTimeout(testKey);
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
    saveProvider(id, key, $('model').value || PROVIDERS[id].model, $('remember').checked);
    const text = pending;
    $('settings').close();
    if (text) send(text);
  };
  $('settings').onclose = () => { pending = ''; testId++; $('apiKey').value = ''; };

  document.querySelectorAll('dialog').forEach((d) => {
    d.querySelector('[data-close]').onclick = () => d.close();
  });

  buildContact();
  setSidebar(document.documentElement.classList.contains('side-open'));
  Chats.render();
  updateKeyDot();
  updateSend();
})();
