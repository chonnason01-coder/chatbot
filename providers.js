// ผู้ให้บริการ AI ทั้ง 3 เจ้า: ใช้ร่วมกันทั้งหน้าเว็บ หลังบ้าน และเซิร์ฟเวอร์บน Cloudflare
(function () {
  'use strict';

  /* ---------- ผู้ให้บริการ AI ---------- */
  const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
  const claudeHeaders = (key) => ({
    'x-api-key': key,
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
  });

  const systemPrompt = (search) => (search && globalThis.HELPDESK_CONFIG.searchPrompt ? `${globalThis.HELPDESK_CONFIG.systemPrompt}\n\n${globalThis.HELPDESK_CONFIG.searchPrompt}` : globalThis.HELPDESK_CONFIG.systemPrompt);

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

  globalThis.HELPDESK_PROVIDERS = { PROVIDERS, stripCites };
})();
