import test from 'node:test';
import assert from 'node:assert/strict';
import { recordToMessages, parseChunk, extractMeta, cleanText } from '../lib/transcript.js';

test('cleanText strips system reminders and IDE tags', () => {
  const s = '<system-reminder>secret</system-reminder>hello<ide_selection>x</ide_selection>';
  assert.equal(cleanText(s), 'hello');
});

test('user string and assistant blocks map to messages', () => {
  const u = recordToMessages({ type: 'user', uuid: 'u1', message: { content: 'hi there' } });
  assert.deepEqual(u.map((m) => [m.role, m.kind, m.text]), [['user', 'text', 'hi there']]);

  const a = recordToMessages({
    type: 'assistant', uuid: 'a1',
    message: { content: [
      { type: 'thinking', thinking: 'hmm' },
      { type: 'text', text: 'Sure' },
      { type: 'tool_use', name: 'Bash', input: { command: 'ls -la' } },
    ] },
  });
  assert.deepEqual(a.map((m) => m.kind), ['text', 'tool']);
  assert.equal(a[1].name, 'Bash');
  assert.equal(a[1].text, 'ls -la');
});

test('tool_result, sidechain and meta records', () => {
  const r = recordToMessages({
    type: 'user', uuid: 'r1',
    message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: 'ok' }], is_error: true }] },
  });
  assert.equal(r[0].kind, 'tool_result');
  assert.equal(r[0].error, true);
  assert.deepEqual(recordToMessages({ type: 'user', isSidechain: true, message: { content: 'x' } }), []);
  assert.deepEqual(recordToMessages({ type: 'user', isMeta: true, message: { content: 'x' } }), []);
  assert.deepEqual(recordToMessages({ type: 'attachment' }), []);
});

test('parseChunk tolerates garbage lines', () => {
  const good = JSON.stringify({ type: 'user', uuid: 'u', message: { content: 'yo' } });
  assert.equal(parseChunk(`not json\n${good}\n{"trunc`).length, 1);
});

test('extractMeta prefers ai-title, falls back to prompts', () => {
  const head = JSON.stringify({ type: 'user', cwd: '/p', message: { content: 'first prompt' } });
  const tail = JSON.stringify({ type: 'ai-title', aiTitle: 'Nice title' });
  assert.equal(extractMeta(head, tail).title, 'Nice title');
  assert.equal(extractMeta(head, '').cwd, '/p');
  assert.equal(extractMeta(head, '').title, 'first prompt');
});
