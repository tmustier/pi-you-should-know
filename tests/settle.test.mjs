import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';

// Terminal-mode notes with a scripted side model: each side request takes the next reply
// and records the prompt it was sent, so the tests see exactly what the side agent was asked.
const home = mkdtempSync(join(tmpdir(), 'ysk-settle-'));
process.env.YSK_DEBUG = '1';
after(() => rmSync(home, { recursive: true, force: true }));
const data = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'node:os') return { url: data(`export const homedir = () => ${JSON.stringify(home)}`), shortCircuit: true };
  if (specifier === '@earendil-works/pi-coding-agent') return { url: data('export class DynamicBorder {}; export const getMarkdownTheme = () => ({})'), shortCircuit: true };
  if (specifier === '@earendil-works/pi-tui') return { url: data(`
    export class Container {}; export class Text {};
    export class Markdown { constructor(text) { this.text = text; } render() { return this.text.split('\\n').map((line) => '  ' + line); } };
    export const matchesKey = () => false;
    export const truncateToWidth = (s) => s;
    export const wrapTextWithAnsi = (s) => [s];
    export const visibleWidth = (s) => s.length;
  `), shortCircuit: true };
  return next(specifier, context);
}});
const { default: extension } = await import(process.env.YSK_TEST_SOURCE ?? '../extensions/you-should-know/index.ts');

const settleDown = () => new Promise((resolve) => setTimeout(resolve, 20));
const tui = { terminal: { rows: 40 } };
function open(session, api = 'anthropic-messages') {
  const handlers = new Map();
  const replies = [];
  const prompts = [];
  const notices = [];
  const sent = [];
  // Session entries the extension appends, and the options of each side request.
  const records = [];
  const requestOptions = [];
  const sentPayloads = [];
  const branch = [{ type: 'message', id: 'turn-1' }];
  let widget;
  let idle = false;
  extension({
    on: (event, handler) => handlers.set(event, handler), registerCommand() {}, registerShortcut() {}, sendUserMessage: (text) => sent.push(text),
    appendUsage: (record) => records.push({ type: 'usage', ...record }),
    appendEntry: (customType, data) => records.push({ type: 'custom', customType, data }),
  });
  const ctx = {
    mode: 'tui', hasUI: true, cwd: home, isIdle: () => idle,
    model: { id: 'fixture', provider: 'fixture', api },
    getSystemPrompt: () => 'system',
    modelRegistry: { complete: async (model, context, options) => {
      prompts.push(context.messages.at(-1).content[0].text);
      requestOptions.push(options);
      // Responses-style APIs send `input` items; the others send `messages`.
      const built = api === 'openai-responses'
        ? { model: 'fixture', input: context.messages.map((m) => ({ role: m.role, content: m.content })) }
        : { model: 'fixture', messages: context.messages };
      sentPayloads.push(options.onPayload(built) ?? built);
      const text = await (replies.shift() ?? 'learn: none');
      return { content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text }], usage: { cacheRead: 1200, cacheWrite: 0 }, stopReason: 'stop', model: model.id };
    } },
    sessionManager: { getSessionDir: () => home, getSessionId: () => session, getBranch: () => [...branch] },
    ui: { notify: (message) => notices.push(message), setWidget: (_name, value) => { widget = value; } },
  };
  handlers.get('session_start')({}, ctx);
  handlers.get('agent_start')({}, ctx);
  let turn = 0;
  const llm = { llmMessages: [{ role: 'user', content: [{ type: 'text', text: 'work' }] }] };
  return {
    replies, prompts, notices, sent, records, requestOptions, sentPayloads, branch, llm,
    // The main agent's request as the provider sent it.
    mainRequest: (payload) => handlers.get('before_provider_request')({ payload }, ctx),
    main: (messages, cached) => {
      handlers.get('before_provider_request')({ payload: { model: 'fixture', messages } }, ctx);
      handlers.get('message_end')({ message: { role: 'assistant', usage: { cacheRead: cached, cacheWrite: 0 } } });
    },
    // The same model id served by another provider, whose requests have another format.
    switchProvider: (provider, nextApi) => { ctx.model = { ...ctx.model, provider, api: nextApi }; },
    input: () => handlers.get('input')({ source: 'tui', text: 'new work' }, ctx),
    restart: () => handlers.get('session_start')({}, ctx),
    // Pi numbers turns within a run; a check runs on every sixth.
    turns: async (n) => { for (let i = 0; i < n; i++) { handlers.get('turn_end')({ turnIndex: ++turn, context: llm }, ctx); await settleDown(); } },
    end: async () => { await handlers.get('agent_before_settle')({ context: llm }, ctx); await settleDown(); turn = 0; },
    lines: () => {
      const component = widget?.(tui, { fg: (_n, t) => t, bold: (t) => t });
      return component ? component.render(200) : [];
    },
    // Fullscreen mouse: render, then left-click column x of row y.
    click: async (x, y) => {
      const component = widget(tui, { fg: (_n, t) => t, bold: (t) => t });
      component.render(200);
      component.handleMouse({ type: 'click', button: 'left', x, y });
      await settleDown();
    },
    // /compact: the run has settled, but Pi is not idle until the summary is written.
    compact: () => { handlers.get('agent_settled')({}, ctx); idle = false; },
    compacted: async () => { idle = true; await new Promise((resolve) => setTimeout(resolve, 300)); },
    press: async (text, label) => {
      const lines = widget(tui, { fg: (_n, t) => t, bold: (t) => t }).render(200);
      const y = lines.findIndex((line) => line.includes(text) && line.includes(label));
      assert.ok(y >= 0, `no ${label} on ${text}:\n${lines.join('\n')}`);
      const component = widget(tui, { fg: (_n, t) => t, bold: (t) => t });
      component.render(200);
      component.handleMouse({ type: 'click', button: 'left', x: lines[y].indexOf(label) + 1, y });
      await settleDown();
    },
    close: () => handlers.get('session_shutdown')({}, ctx),
  };
}
// Every note line ends with its one-click answers.
const B = '  [Ask agent]  [Later]  [\u00d7]';
const HELD = ' (for later)  [Ask agent]  [\u00d7]';
const note = (line) => `learn: ${line}\ntag: Heads up\nevidence: none\nexplain: **${line}**`;
const events = () => readFileSync(join(home, '.pi/agent/you-should-know/checks.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('the terminal shows one note and a count of the rest', async () => {
  const s = open('one-at-a-time');
  s.replies.push(note('First thing.'), note('Second thing.'), note('Third thing.'));
  await s.turns(18);
  assert.deepEqual(s.lines(), ['\u2726 Heads up \u00b7 First thing.' + B, '  2 more waiting']);
  await s.click(3, 1);
  assert.deepEqual(s.lines(), ['\u2726 Heads up \u00b7 First thing.' + B, '\u2727 Heads up \u00b7 Second thing.' + B, '\u2727 Heads up \u00b7 Third thing.' + B, '  Show one']);
  await s.click(3, 3);
  assert.equal(s.lines().length, 2);
  s.close();
});

test('a later check settles notes the agent has dealt with and says how long they waited', async () => {
  const s = open('settle-at-check');
  s.replies.push(note('The agent just read a broken lockfile.'), note('Tests were skipped.'));
  await s.turns(12);
  assert.equal(s.lines().length, 2);
  s.replies.push('settled: #1\nlearn: none');
  await s.turns(6);
  assert.match(s.prompts.at(-1), /- #1 \(raised 12 steps ago\): The agent just read a broken lockfile\.\n- #2 \(raised 6 steps ago\): Tests were skipped\./);
  assert.deepEqual(s.lines(), ['\u2726 Heads up \u00b7 Tests were skipped.' + B]);
  assert.ok(events().some((e) => e.event === 'settled' && e.via === 'check' && e.line === 'The agent just read a broken lockfile.'));
  s.close();
});

test('the end of a run settles notes once, unless the last check saw the final step', async () => {
  const s = open('settle-at-end');
  s.replies.push(note('Deploy was skipped.'));
  await s.turns(7);
  s.replies.push('settled: #1');
  await s.end();
  assert.deepEqual(s.lines(), []);
  const asked = s.prompts.length;
  s.replies.push(note('Another note.'));
  await s.turns(6);
  await s.end();
  assert.equal(s.prompts.length, asked + 1, 'no settle request when the last check saw the final step');
  s.close();
});

test('a full queue keeps its notes and holds new ones back for later', async () => {
  const s = open('queue-full');
  for (let i = 1; i <= 5; i++) s.replies.push(note(`Note ${i}.`));
  await s.turns(30);
  s.replies.push('settled: none\n' + note('Note 6.'));
  await s.turns(6);
  assert.deepEqual(s.lines(), ['\u2726 Heads up \u00b7 Note 1.' + B, '  4 more waiting']);
  assert.ok(events().some((e) => e.outcome === 'queue_full' && e.line === 'Note 6.'));
  s.close();
});

test('a delayed detection is settled after the final step even when no notes were waiting', { timeout: 2000 }, async () => {
  const s = open('delayed-detection');
  const pending = Promise.withResolvers();
  s.replies.push(pending.promise, 'settled: #1');
  await s.turns(7);
  await s.end();
  pending.resolve(note('Delayed note.'));
  await settleDown();
  assert.deepEqual(s.lines(), []);
  assert.equal(s.prompts.length, 2);
  await s.end();
  assert.equal(s.prompts.length, 2);
  s.close();
});

for (const interrupt of ['input', 'restart', 'close']) test(`queued settling does not outlive ${interrupt}`, async () => {
  const s = open('queued-' + interrupt);
  s.replies.push(note('Keep this note: ' + interrupt));
  await s.turns(6);
  const pending = Promise.withResolvers();
  s.replies.push(pending.promise);
  await s.turns(7);
  await s.end();
  s[interrupt]();
  pending.resolve('learn: none');
  await settleDown();
  assert.equal(s.prompts.length, 2);
  assert.match(s.lines()[0], /Keep this note/);
  s.close();
});

for (const via of ['check', 'end']) test(`new input invalidates an in-flight ${via} settlement`, async () => {
  const s = open('stale-' + via);
  s.replies.push(note('Still relevant: ' + via));
  await s.turns(7);
  const pending = Promise.withResolvers();
  s.replies.push(pending.promise);
  if (via === 'check') await s.turns(5); else await s.end();
  s.input();
  pending.resolve('settled: #1\nlearn: none');
  await settleDown();
  assert.match(s.lines()[0], /Still relevant/);
  s.close();
});

test('a check settles an old note without immediately re-raising its duplicate', async () => {
  const s = open('duplicate-settled');
  s.replies.push(note('Duplicate note.'));
  await s.turns(6);
  // Session notes can outlive the bounded global seen history.
  const file = join(home, '.pi/agent/you-should-know/state.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...state, seen: [] }));
  s.restart();
  s.replies.push('settled: #1\n' + note('Duplicate note.'));
  await s.turns(6);
  assert.deepEqual(s.lines(), []);
  s.close();
});

test('concurrent explanation cannot overwrite detection cache diagnostics', async () => {
  const s = open('concurrent-cache');
  s.replies.push('learn: Explain this.\ntag: Heads up');
  await s.turns(6);
  const pending = Promise.withResolvers();
  s.main([{ role: 'user', content: [{ type: 'text', text: 'work' }] }], 1200);
  s.replies.push(pending.promise);
  await s.turns(6);
  // The explanation sees a different, nonmatching main prefix while detection waits.
  s.main([{ role: 'user', content: [{ type: 'text', text: 'different' }] }], 9000);
  s.replies.push('An explanation.');
  await s.click(3, 0);
  pending.resolve('learn: none');
  await settleDown();
  const check = events().findLast((e) => e.event === 'check');
  assert.deepEqual(check.cache, { read: 1200, expected: 1200, ok: true });
  assert.equal(check.align.common, 1);
  assert.ok(!s.notices.some((n) => n.includes('fewer than')));
  s.close();
});


test('opening a note without an explanation writes one, and a failure can be retried', async () => {
  const s = open('explanation-retry');
  s.replies.push('learn: A note without an explanation.\ntag: Heads up');
  await s.turns(6);
  s.replies.push({ then: (_resolve, reject) => reject(new Error('model unavailable')) });
  await s.click(3, 0);
  assert.ok(s.lines().some((line) => line.includes('model unavailable')));
  assert.equal(s.lines().at(-1).trim(), '[Try again]');
  s.replies.push('The explanation is available now.');
  await s.click(3, s.lines().length - 1);
  assert.deepEqual(s.lines().slice(1).map((line) => line.trim()), ['The explanation is available now.', '[Ask agent]  [Later]  [Dismiss]']);
  // Closing and reopening the note shows the same explanation without asking again.
  const asked = s.prompts.length;
  await s.click(3, 0);
  assert.equal(s.lines().length, 1);
  await s.click(3, 0);
  assert.equal(s.lines()[1].trim(), 'The explanation is available now.');
  assert.equal(s.prompts.length, asked);
  s.close();
});

test('Ask agent sends the explanation the open note shows', async () => {
  const s = open('ask-sends-shown');
  s.replies.push('learn: The agent skipped a step.\ntag: Heads up', 'Written when the note was opened.');
  await s.turns(6);
  await s.click(3, 0);
  assert.equal(s.lines()[1].trim(), 'Written when the note was opened.');
  await s.click(3, s.lines().length - 1);
  assert.deepEqual(s.sent, ['Here is a note offered by a side agent:\n> Heads up \u00b7 The agent skipped a step.\n>\n> Written when the note was opened.']);
  s.close();
});

const sideCalls = (s) => s.records.filter((r) => r.type === 'custom').map((r) => r.data);

test('every check, settle and explanation records its usage, then a side-call entry, in this session', async () => {
  const s = open('side-call-records');
  const pending = Promise.withResolvers();
  s.replies.push(pending.promise);
  await s.turns(6);
  // A message that arrives while the check runs does not change the turn it belongs to.
  s.branch.push({ type: 'custom', id: 'not-a-message' }, { type: 'message', id: 'turn-2' });
  pending.resolve('learn: A side call raised this note.\ntag: Heads up');
  await settleDown();
  s.replies.push('An explanation.');
  await s.click(3, 0);
  s.replies.push('settled: none');
  await s.turns(1);
  await s.end();
  assert.deepEqual(s.records.map((r) => r.type === 'usage' ? `usage:${r.kind}` : `${r.customType}:${r.data.kind}`), [
    'usage:you_should_know_check', 'side-call:you_should_know_check',
    'usage:you_should_know_explain', 'side-call:you_should_know_explain',
    'usage:you_should_know_settle', 'side-call:you_should_know_settle',
  ]);
  assert.deepEqual(s.records[0], { type: 'usage', kind: 'you_should_know_check', provider: 'fixture', model: 'fixture', usage: { cacheRead: 1200, cacheWrite: 0 } });
  const [check, explanation, settled] = sideCalls(s);
  assert.equal(typeof check.latencyMs, 'number');
  assert.deepEqual({ ...check, latencyMs: 0 }, {
    kind: 'you_should_know_check', provider: 'fixture', model: 'fixture', parentTurnId: 'turn-1',
    latencyMs: 0, response: 'learn: A side call raised this note.\ntag: Heads up', stopReason: 'stop',
  });
  assert.equal(explanation.parentTurnId, 'turn-2');
  assert.equal(explanation.response, 'An explanation.');
  assert.equal(settled.response, 'settled: none');
  s.close();
});

test('a check on a Responses API starts with the main request as sent, and may not call its tools', async () => {
  const s = open('responses-prefix', 'openai-responses');
  const work = { role: 'user', content: [{ type: 'text', text: 'work' }] };
  // The Codex provider declares the tools in a leading item that a check's own conversion does not make.
  const tools = { type: 'additional_tools', role: 'developer', tools: [{ name: 'read' }] };
  const later = { type: 'function_call', name: 'read' };
  s.mainRequest({ model: 'fixture', reasoning: { effort: 'low', context: 'all_turns' }, tool_choice: 'auto', input: [tools, work, later] });
  await s.turns(6);
  const [sent] = s.sentPayloads;
  assert.deepEqual(sent.input.slice(0, 2), [tools, work], 'main\'s items first, the leading one included');
  assert.equal(sent.input.length, 3);
  assert.match(sent.input[2].content[0].text, /^<system-reminder>This is a side request/);
  assert.deepEqual(sent.reasoning, { effort: 'low', context: 'all_turns' });
  assert.equal(sent.tool_choice, 'none');
  assert.deepEqual(events().findLast((e) => e.event === 'check').align,
    { aligned: true, format: 'responses', mainLen: 3, forkLen: 2, lead: 1, common: 1 });
  s.close();
});

test('a check keeps the main request as sent when a message in it differs from the check\'s own copy', async () => {
  const s = open('changed-on-the-way-out', 'claude-code-stream-json');
  const work = { role: 'user', content: [{ type: 'text', text: 'work' }] };
  const mark = { type: 'ephemeral', ttl: '1h' };
  // A subagent's notice was added to the first message on its way out, and two more turns followed
  // that the check's copy does not have. Claude Code's own note ends the request.
  const noticed = { role: 'user', content: [{ type: 'text', text: 'work' }, { type: 'text', text: '<subagent-notice>done</subagent-notice>' }] };
  const reply = { role: 'assistant', content: [{ type: 'text', text: 'working' }] };
  const more = { role: 'user', content: [{ type: 'text', text: 'more', cache_control: mark }] };
  const note = { role: 'system', content: [{ type: 'text', text: "Today's date is 2026-12-26." }] };
  s.main([noticed, reply, more, note], 1200);
  s.llm.llmMessages = [work, reply, { role: 'user', content: [{ type: 'text', text: 'more' }] }];
  await s.turns(6);
  const sent = s.sentPayloads[0].messages;
  assert.deepEqual(sent.slice(0, 3), [noticed, reply, more], 'main as sent, the notice and its cache marker included');
  assert.equal(sent.length, 4, 'main\'s closing note is left out');
  assert.match(sent[3].content[0].text, /^<system-reminder>This is a side request/);
  assert.equal(sent[3].content[0].cache_control, undefined);
  const { align } = events().findLast((e) => e.event === 'check');
  assert.deepEqual(align, { aligned: true, format: 'messages', mainLen: 4, forkLen: 4, lead: 0, common: 3 });
  s.close();
});

test('a main request sent through another provider is not copied into a check', async () => {
  const s = open('provider-switch', 'claude-code-stream-json');
  s.main([{ role: 'user', content: [{ type: 'text', text: 'work' }] }], 1200);
  await s.turns(6);
  assert.equal(events().findLast((e) => e.event === 'check').align.aligned, true);
  // Same model id, now on Anthropic's own API: Claude Code's request must not be reused there.
  s.switchProvider('fixture', 'anthropic-messages');
  await s.turns(6);
  assert.deepEqual(events().findLast((e) => e.event === 'check').align, { aligned: false, why: 'provider differs' });
  s.close();
});

test('a side call that finishes after a session change records nothing', async () => {
  const s = open('side-call-restart');
  const pending = Promise.withResolvers();
  s.replies.push(pending.promise);
  await s.turns(6);
  s.restart();
  pending.resolve('learn: none');
  await settleDown();
  assert.deepEqual(s.records, []);
  s.close();
});

test('side requests read main cache without writing or replacing main state', async () => {
  // Claude Code gets no session ID, so the check cannot replace the working agent's process;
  // Anthropic does not touch main's message thread.
  const claudeCode = open('claude-code-options', 'claude-code-stream-json');
  await claudeCode.turns(6);
  assert.equal(claudeCode.requestOptions[0].sessionId, undefined);
  assert.equal(claudeCode.requestOptions[0].disableContinuation, undefined);
  claudeCode.close();
  const anthropic = open('anthropic-options');
  await anthropic.turns(6);
  assert.equal(anthropic.requestOptions[0].disableContinuation, true);
  assert.equal(anthropic.requestOptions[0].sessionId, 'anthropic-options');
  anthropic.close();
  const openai = open('openai-options', 'openai-responses');
  await openai.turns(6);
  assert.equal(openai.requestOptions[0].disableContinuation, undefined);
  assert.equal(openai.requestOptions[0].sessionId, 'openai-options');
  openai.close();
});

test('Later moves on to the next note, keeps the first across a restart and makes room for new ones', async () => {
  const s = open('later');
  for (let i = 1; i <= 5; i++) s.replies.push(note(`Later ${i}.`));
  await s.turns(30);
  await s.press('Later 1.', '[Later]');
  assert.deepEqual(s.lines(), ['\u2726 Heads up \u00b7 Later 2.' + B, '  3 more waiting \u00b7 1 for later']);
  s.replies.push('settled: none\n' + note('Later 6.'));
  await s.turns(6);
  assert.match(s.prompts.at(-1), /Later 1\./, 'the agent can still settle it');
  assert.equal(s.lines()[1], '  4 more waiting \u00b7 1 for later');
  s.restart();
  assert.equal(s.lines()[1], '  4 more waiting \u00b7 1 for later');
  for (const i of [2, 3, 4, 5, 6]) await s.press(`Later ${i}.`, '[\u00d7]');
  assert.ok(s.lines().includes('  1 for later'));
  await s.press('1 for later', '1 for later');
  assert.ok(s.lines().includes('\u2727 Heads up \u00b7 Later 1.' + HELD));
  await s.press('Later 1.', '[Ask agent]');
  assert.match(s.sent[0], /Later 1\./);
  s.close();
});

test('Ask agent during compaction keeps the note and sends it once when compaction finishes', async () => {
  const s = open('ask-while-compacting');
  s.replies.push(note('Asked while compacting.'));
  await s.turns(6);
  s.compact();
  await s.press('Asked while compacting.', '[Ask agent]');
  assert.deepEqual(s.lines(), ['  1 sending after compaction']);
  // Quitting before it was sent brings it back as a waiting note.
  s.restart();
  assert.deepEqual(s.lines(), ['\u2726 Heads up \u00b7 Asked while compacting.' + B]);
  await s.press('Asked while compacting.', '[Ask agent]');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(s.sent, []);
  await s.compacted();
  await s.compacted();
  assert.equal(s.sent.length, 1);
  assert.deepEqual(s.lines(), []);
  s.close();
});
