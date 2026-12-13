import test from 'node:test';
import assert from 'node:assert/strict';
import { promptInfo, latestSessionRows } from './prompt-traces.mjs';

test('only the latest launched session is shown, even when an older session finishes later', () => {
  const rows = [
    { span_id: 'legacy' },
    { session_id: 'old', session_started_at: '2026-09-09T10:00:00Z' },
    { session_id: 'new', session_started_at: '2026-09-09T11:00:00Z' },
    { session_id: 'old', session_started_at: '2026-09-09T10:00:00Z' },
    { session_id: 'new', session_started_at: '2026-09-09T11:00:00Z' },
  ];
  assert.deepEqual(latestSessionRows(rows), [rows[2], rows[4]]);
  assert.equal(rows.length, 5);
  assert.deepEqual(latestSessionRows([rows[0]]), []);
});

const user = (text) => ({ role: 'user', content: [{ type: 'input_text', text }] });
const context = user('<environment_context>local</environment_context>');
test('labels use actual user text and omit background title jobs and context-only requests', () => {
  assert.equal(promptInfo({ input: [context, user('Whatever I actually typed')] }).title, 'Whatever I actually typed');
  assert.equal(promptInfo({ input: [context] }), null);
  assert.equal(promptInfo({ input: [user('Generate a concise, single-line task title of at most 36 characters\n\nUser prompt:\nhello')] }), null);
  assert.equal(promptInfo({ input: [user('<in-app-browser-context source="ambient">metadata</in-app-browser-context>\n## My request:\nFix this')] }).title, 'Fix this');
});

test('the message Claude Code sends to resume after a max_tokens cutoff continues the turn instead of opening one', () => {
  const resume = { role: 'user', content: 'Output token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.' };
  const prompt = { role: 'user', content: 'Explain git branches' };
  const cut = { role: 'assistant', content: [{ type: 'text', text: 'Git branches are' }] };
  const first = promptInfo({ messages: [prompt] });
  const second = promptInfo({ messages: [prompt, cut, resume] });
  const third = promptInfo({ messages: [prompt, cut, resume, cut, resume] });
  assert.equal(second.title, 'Explain git branches');
  assert.equal(second.continuation, true);
  assert.equal(second.prefix, first.prefix);
  assert.equal(third.prefix, first.prefix);
  assert.equal(third.continuation, true);
  // A person's own prompt that is not that message still starts its own turn.
  assert.equal(promptInfo({ messages: [prompt, cut, { role: 'user', content: 'Now explain rebasing' }] }).title, 'Now explain rebasing');
});

test('catch-up requests are excluded before selecting the latest visible session', () => {
  const recap = 'Write a brief catch-up for a user returning to this Codex task. In at most 40 words explain the objective. Recent conversation: User: Read package.json';
  assert.equal(promptInfo({ input: [context, user(recap)] }), null);
  assert.equal(promptInfo({ input: recap }), null);
  assert.equal(promptInfo({ input: [user('Explain how catch-up summaries work')] }).title, 'Explain how catch-up summaries work');
});

test('trace titles show the request after a Claude Code attribution reminder', async () => {
  const { promptAsWritten } = await import('./prompt-traces.mjs');
  const reminder = '<system-reminder>\nAttribution for git commits and pull requests you create from here on\n</system-reminder>';
  const raw = reminder + '\n\nList the directory';
  assert.equal(promptAsWritten(raw), 'List the directory');
  assert.equal(promptInfo({ input: [user(raw)] }).title, raw);
  for (const text of [reminder, 'Discuss ' + raw, raw.replace('</system-reminder>', ''),
    '<system-reminder>example</system-reminder>\n\nExplain this']) {
    assert.equal(promptAsWritten(text), text);
  }
});

const marker = { type: 'ephemeral' };
const anthropic = (...messages) => ({ messages });
const key = (payload) => promptInfo(payload).prefix;
const history = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: [{ type: 'text', text: 'done' }] }];

test('a resumed Claude Code loop keeps one turn key when the prompt changes shape between requests', () => {
  const first = anthropic(...history, { role: 'user', content: [{ type: 'text', text: 'run the tests', cache_control: marker }] });
  const later = anthropic(...history, { role: 'user', content: 'run the tests' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'node --test' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x', cache_control: marker }] });
  assert.equal(promptInfo(first).continuation, false);
  assert.equal(promptInfo(later).continuation, true);
  assert.equal(key(first), key(later));
});

test('only the provider cache marker is ignored when keying a conversation', () => {
  const plain = anthropic({ role: 'user', content: [{ type: 'text', text: 'hi' }] });
  // Marker on the message, on the block, and on a block inside a tool result.
  assert.equal(key(anthropic({ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: marker }] })), key(plain));
  assert.equal(key(anthropic({ role: 'user', cache_control: marker, content: 'hi' })), key(plain));
  const result = (block) => anthropic({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [block] }] }, { role: 'user', content: 'go' });
  assert.equal(key(result({ type: 'text', text: 'out', cache_control: marker })), key(result({ type: 'text', text: 'out' })));
  // A `cache_control` the agent or a tool wrote is content, wherever it is nested deeper than that.
  const call = (input) => anthropic({ role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Write', input }] }, { role: 'user', content: 'go' });
  assert.notEqual(key(call({ file: 'a', cache_control: 'on' })), key(call({ file: 'a', cache_control: 'off' })));
  assert.notEqual(key(call({ file: 'a', cache_control: 'on' })), key(call({ file: 'a' })));
  const struct = (value) => anthropic({ role: 'user', content: [{ type: 'text', text: 'hi' }], metadata: { cache_control: value } });
  assert.notEqual(key(struct('a')), key(struct('b')));
  const args = (arguments_) => ({ input: [{ type: 'function_call', call_id: 'c', name: 'x', arguments: arguments_ }, { role: 'user', content: [{ type: 'input_text', text: 'go' }] }] });
  assert.notEqual(key(args('{"cache_control":1}')), key(args('{"cache_control":2}')));
});

test('different prompts, histories and attachments keep different keys', () => {
  const ask = (text, past = history) => anthropic(...past, { role: 'user', content: text });
  assert.notEqual(key(ask('run the tests')), key(ask('run the linter')));
  assert.notEqual(key(ask('run the tests')), key(ask('run the tests', [{ role: 'user', content: 'other' }, ...history.slice(1)])));
  assert.notEqual(key(ask('run the tests')), key(ask('run the tests', [])));
  const image = (data) => anthropic({ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }, { type: 'text', text: 'what is this' }] });
  assert.equal(key(image('AAAA')), key(image('AAAA')));
  assert.notEqual(key(image('AAAA')), key(image('BBBB')));
  const withBlock = (extra) => anthropic({ role: 'user', content: [{ type: 'text', text: 'hi' }, ...extra] });
  assert.notEqual(key(withBlock([])), key(withBlock([{ type: 'text', text: 'and more' }])));
});

test('Responses and Codex request shapes keep their keys', () => {
  const codex = { input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'rules' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix it' }] }] };
  const again = JSON.parse(JSON.stringify(codex));
  assert.equal(key(codex), key(again));
  assert.equal(promptInfo(codex).continuation, false);
  const loop = { input: [...codex.input, { type: 'function_call', call_id: 'c', name: 'shell', arguments: '{}' }, { type: 'function_call_output', call_id: 'c', output: 'ok' }] };
  assert.equal(key(loop), key(codex));
  assert.equal(promptInfo(loop).continuation, true);
  assert.equal(promptInfo({ input: 'plain string prompt' }).prefix, 'plain string prompt');
});


test('only the agent\'s own work after the prompt makes a request a continuation', () => {
  const prompt = { role: 'user', content: [{ type: 'text', text: 'run the tests' }] };
  const system = { role: 'system', content: 'agent rules' };
  const continues = (...suffix) => promptInfo({ messages: [prompt, ...suffix] }).continuation;
  assert.equal(continues(), false);
  assert.equal(continues(system), false, 'system text the agent appends after the prompt');
  assert.equal(continues(system, system), false);
  assert.equal(continues({ role: 'developer', content: 'rules' }), false);
  assert.equal(continues({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] }), false);
  assert.equal(continues(system, { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] }), true);
  assert.equal(continues({ role: 'assistant', content: 'thinking out loud' }), true);
  // Chat Completions and Responses shapes.
  assert.equal(continues({ role: 'assistant', tool_calls: [{ id: 'c', type: 'function' }] }, { role: 'tool', tool_call_id: 'c', content: 'ok' }), true);
  assert.equal(continues({ type: 'function_call', call_id: 'c', name: 'shell', arguments: '{}' }, { type: 'function_call_output', call_id: 'c', output: 'ok' }), true);
  assert.equal(continues({ type: 'reasoning', summary: [] }), true);
  assert.equal(continues({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }), true);
});
