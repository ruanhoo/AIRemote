// Turns raw Claude Code JSONL transcript records into compact UI messages.

const STRIP_BLOCKS = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/g,
  /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g,
  /<ide_[a-z_]+>[\s\S]*?<\/ide_[a-z_]+>/g,
];

export function cleanText(s) {
  let out = String(s);
  for (const re of STRIP_BLOCKS) out = out.replace(re, '');
  return out.trim();
}

const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);

function summarizeToolInput(input) {
  if (!input || typeof input !== 'object') return '';
  for (const k of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt']) {
    if (typeof input[k] === 'string' && input[k]) return clip(input[k].replace(/\s+/g, ' '), 160);
  }
  return clip(JSON.stringify(input), 160);
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => (b?.type === 'text' ? b.text : b?.type === 'image' ? '[image]' : '')).join('\n');
  }
  return '';
}

/** One JSONL record -> zero or more UI messages. */
export function recordToMessages(rec) {
  if (!rec || rec.isSidechain || rec.isMeta) return [];
  const ts = rec.timestamp;
  const base = rec.uuid || `${ts}`;
  const out = [];

  if (rec.type === 'user') {
    const c = rec.message?.content;
    if (typeof c === 'string') {
      const text = cleanText(c);
      if (text) out.push({ id: base, role: 'user', kind: 'text', text, ts });
    } else if (Array.isArray(c)) {
      c.forEach((b, i) => {
        const id = `${base}:${i}`;
        if (b.type === 'text') {
          const text = cleanText(b.text || '');
          if (text) out.push({ id, role: 'user', kind: 'text', text, ts });
        } else if (b.type === 'image') {
          out.push({ id, role: 'user', kind: 'text', text: '[image]', ts });
        } else if (b.type === 'tool_result') {
          out.push({
            id, role: 'tool', kind: 'tool_result', error: !!b.is_error,
            text: clip(cleanText(resultText(b.content)), 1200), ts,
          });
        }
      });
    }
  } else if (rec.type === 'assistant') {
    const c = rec.message?.content;
    if (Array.isArray(c)) {
      c.forEach((b, i) => {
        const id = `${base}:${i}`;
        if (b.type === 'text') {
          const text = (b.text || '').trim();
          if (text) out.push({ id, role: 'assistant', kind: 'text', text, ts });
        } else if (b.type === 'tool_use') {
          out.push({ id, role: 'assistant', kind: 'tool', name: b.name, text: summarizeToolInput(b.input), ts });
        }
      });
    }
  }
  return out;
}

/** Parse a chunk of JSONL text (must end on a line boundary or be tolerant of a bad last line). */
export function parseChunk(text) {
  const msgs = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    msgs.push(...recordToMessages(rec));
  }
  return msgs;
}

/** Pull title / cwd / prompts out of head+tail slices of a transcript. */
export function extractMeta(headText, tailText) {
  const meta = {};
  const scan = (text, fn) => {
    for (const line of text.split('\n')) {
      if (!line) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      fn(r);
    }
  };
  scan(headText, (r) => {
    if (!meta.cwd && typeof r.cwd === 'string') meta.cwd = r.cwd;
    if (!meta.firstPrompt && r.type === 'user' && !r.isMeta && !r.isSidechain) {
      const c = r.message?.content;
      const t = typeof c === 'string' ? c : Array.isArray(c) ? c.find((b) => b.type === 'text')?.text : '';
      const cleaned = cleanText(t || '');
      if (cleaned) meta.firstPrompt = clip(cleaned, 120);
    }
  });
  scan(tailText, (r) => {
    if (r.type === 'ai-title' && r.aiTitle) meta.title = r.aiTitle;
    if (r.type === 'custom-title' && r.customTitle) meta.customTitle = r.customTitle;
    if (r.type === 'last-prompt' && r.lastPrompt) meta.lastPrompt = clip(String(r.lastPrompt), 120);
    if (!meta.cwd && typeof r.cwd === 'string') meta.cwd = r.cwd;
  });
  meta.title = meta.customTitle || meta.title || meta.lastPrompt || meta.firstPrompt || '(untitled)';
  return meta;
}
