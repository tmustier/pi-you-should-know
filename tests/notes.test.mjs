import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';

const home = mkdtempSync(join(tmpdir(), 'ysk-test-'));
after(() => rmSync(home, { recursive: true, force: true }));
const data = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const piRequire = createRequire(realpathSync(execFileSync('sh', ['-c', 'command -v pi'], { encoding: 'utf8' }).trim()));
const tui = piRequire.resolve('@earendil-works/pi-tui');
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'node:os') return { url: data(`export const homedir = () => ${JSON.stringify(home)}`), shortCircuit: true };
  if (specifier === '@earendil-works/pi-coding-agent') return { url: data('export class DynamicBorder { render() { return [] } invalidate() {} }; export const getMarkdownTheme = () => new Proxy({}, { get: () => (s) => s })'), shortCircuit: true };
  if (specifier === '@earendil-works/pi-tui') return { url: pathToFileURL(tui).href, shortCircuit: true };
  return next(specifier, context);
}});
const { default: extension } = await import(process.env.YSK_TEST_SOURCE ?? '../extensions/you-should-know/index.ts');
function open(session, sessionDir = home) {
  const handlers = new Map();
  const notices = [];
  let command;
  extension({ on: (event, handler) => handlers.set(event, handler), registerCommand: (_, value) => { command = value.handler; }, registerShortcut() {} });
  const ctx = {
    mode: 'rpc', hasUI: false, isIdle: () => false,
    sessionManager: { getSessionDir: () => sessionDir, getSessionId: () => session },
    ui: { notify: (message) => notices.push(message) },
  };
  handlers.get('session_start')({}, ctx);
  return { notices, command: (text) => command(text, ctx), input: (text) => handlers.get('input')({ source: 'rpc', text }, ctx), close: () => handlers.get('session_shutdown')({}, ctx) };
}
const state = () => { const file = join(home, '.pi/agent/you-should-know/state.json'); return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { ignoredInARow: 0, skip: 0 }; };

test('RPC prompts count ignored notes and back off, but ysk commands do not', async () => {
  const client = open('backoff');
  for (let i = 0; i < 3; i++) await client.command('test');
  client.input('/ysk status');
  client.input('first user prompt');
  await client.command('status');
  assert.match(client.notices.at(-1), /skip 0/);
  client.input('second user prompt');
  assert.equal(state().ignoredInARow, 3);
  assert.equal(state().skip, 1);
  client.close();
});

 test('a failed atomic replacement preserves the previous session notes', async () => {
  const client = open('interrupted-write');
  await client.command('test');
  const file = join(home, 'artifacts/interrupted-write/you-should-know.json');
  const before = readFileSync(file, 'utf8');
  const rename = fs.renameSync;
  try {
    fs.renameSync = (source, target) => { if (target === file) throw new Error('simulated interrupted replacement'); return rename(source, target); };
    syncBuiltinESMExports();
    await assert.rejects(client.command('test'), /simulated interrupted replacement/);
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(existsSync(file + '.tmp-' + process.pid), false);
  } finally { fs.renameSync = rename; syncBuiltinESMExports(); client.close(); }
});

test('temporary Pi discovery sessions do not create artifacts in the working directory', async () => {
  const cwd = process.cwd();
  process.chdir(home);
  try {
    const client = open('temporary-discovery', '');
    await client.command('test');
    client.close();
    assert.equal(existsSync(join(home, 'artifacts/temporary-discovery')), false);
  } finally { process.chdir(cwd); }
});

test('each note ends with Ask agent and × buttons that answer it in one click', async () => {
  const handlers = new Map();
  const sent = [];
  let command, widget;
  extension({ on: (event, handler) => handlers.set(event, handler), registerCommand: (_, value) => { command = value.handler; }, registerShortcut() {}, sendUserMessage: (text) => sent.push(text) });
  const ctx = {
    mode: 'tui', hasUI: true, isIdle: () => true, cwd: home,
    sessionManager: { getSessionDir: () => home, getSessionId: () => 'inline-buttons' },
    ui: { notify() {}, setWidget: (_, factory) => { widget = factory?.({ terminal: { rows: 40 } }, { fg: (_, s) => s, bold: (s) => s }); } },
  };
  handlers.get('session_start')({}, ctx);
  const click = (text, label) => {
    const lines = widget.render(100);
    const y = lines.findIndex((line) => line.includes(text));
    assert.ok(y >= 0, `no line contains ${text}:\n${lines.join('\n')}`);
    widget.handleMouse({ type: 'click', button: 'left', x: lines[y].indexOf(label) + 1, y });
  };
  await command('test', ctx);
  assert.match(widget.render(100)[0], /This is a test note from \/ysk test\. {2}\[Ask agent\] {2}\[Later\] {2}\[×\]$/);
  // One click on the note's text opens it with its explanation, then the evidence, then the buttons.
  click('test note', 'Heads up');
  assert.deepEqual(widget.render(100).slice(1).map((line) => line.trim()), [
    'Nothing is wrong. This note only checks that notes reach your screen.',
    'Evidence: /ysk test',
    '[Ask agent]  [Later]  [Dismiss]',
  ]);
  click('test note', '[Ask agent]');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /This is a test note/);
  assert.match(sent[0], /Nothing is wrong\./);
  await command('test', ctx);
  click('test note', '[×]');
  assert.deepEqual(widget.render(100), ['  Dismissed · Undo']);
  click('Undo', 'Undo');
  assert.match(widget.render(100)[0], /test note/);
  click('test note', '[×]');
  // Wrapping uses the full width, not a column reserved for buttons.
  await command('test', ctx);
  for (const width of [20, 30, 35, 40]) {
    const lines = widget.render(width).filter((line) => !line.includes('Undo'));
    assert.ok(lines.every((line) => line.length <= width));
    assert.ok(lines[0].length > width - '  [Ask agent]  [Later]  [×]'.length);
    const text = lines.join(' ').replace(/\[Ask agent\]|\[Later\]|\[×\]/g, '').replace(/\s+/g, ' ').trim();
    assert.equal(text, '✦ Heads up · This is a test note from /ysk test.');
  }
  const wrapped = widget.render(44);
  assert.match(wrapped.at(-2), /test\.  \[Ask agent\]  \[Later\]  \[×\]$/);
  const narrow = widget.render(50);
  assert.deepEqual(narrow.slice(0, 2), ['✦ Heads up · This is a test note from /ysk test.', '  [Ask agent]  [Later]  [×]']);
  widget.handleMouse({ type: 'click', button: 'left', x: narrow[1].indexOf('[×]') + 1, y: 1 });
  assert.deepEqual(widget.render(50), ['  Dismissed · Undo']);
  for (const key of ['2', '0', '\r', '\u001b']) {
    await command('test', ctx);
    ctx.ui.select = async (_title, options) => {
      assert.deepEqual(options, ['1 Explain', '2 Ask agent', '3 Later', '0 Dismiss']);
      return options[0];
    };
    ctx.ui.custom = async (factory) => new Promise((done) => {
      const screen = factory({ terminal: { rows: 40 }, requestRender() {} }, { fg: (_, text) => text }, null, done);
      assert.ok(screen.render(100).some((line) => line.includes('[2 Ask agent]')));
      screen.handleInput(key);
    });
    const before = sent.length;
    await command('', ctx);
    assert.equal(sent.length, before + (key === '2' ? 1 : 0));
  }
  for (const pick of ['2 Ask agent', '0 Dismiss']) {
    await command('test', ctx);
    ctx.ui.select = async () => pick;
    const before = sent.length;
    await command('', ctx);
    assert.equal(sent.length, before + (pick[0] === '2' ? 1 : 0));
  }
  handlers.get('session_shutdown')({}, ctx);
});

test('an explanation too long for the terminal scrolls, and its buttons stay on screen', async () => {
  const handlers = new Map();
  const terminal = { rows: 20 };
  const theme = { fg: (_, s) => s, bold: (s) => s };
  let command, widget;
  extension({ on: (event, handler) => handlers.set(event, handler), registerCommand: (_, value) => { command = value.handler; }, registerShortcut() {}, sendUserMessage() {} });
  const points = Array.from({ length: 30 }, (_, i) => `Point ${i + 1}.`);
  const note = { id: 'long', line: 'A long note.', tag: 'Heads up', evidence: 'receipt.txt', explanation: points.join('\n\n'), shownAt: Date.now(), promptsSurvived: 0 };
  mkdirSync(join(home, 'artifacts/long-explanation'), { recursive: true });
  writeFileSync(join(home, 'artifacts/long-explanation/you-should-know.json'), JSON.stringify({ notes: [note], answered: [] }));
  const ctx = {
    mode: 'tui', hasUI: true, isIdle: () => true, cwd: home,
    sessionManager: { getSessionDir: () => home, getSessionId: () => 'long-explanation' },
    ui: { notify() {}, setWidget: (_, factory) => { widget = factory?.({ terminal }, theme); } },
  };
  handlers.get('session_start')({}, ctx);
  const wheel = (wheelDelta) => widget.handleMouse({ type: 'wheel', button: 'none', x: 3, y: 2, wheelDelta });
  assert.equal(widget.render(100).length, 1);
  widget.handleMouse({ type: 'click', button: 'left', x: 3, y: 0 });

  // The open note leaves 10 of the 20 rows for the editor and the rest: its line, seven lines of explanation, where you are, the buttons.
  let lines = widget.render(100);
  assert.equal(lines.length, 10);
  assert.match(lines[0], /A long note\./);
  assert.equal(lines[1].trim(), 'Point 1.');
  assert.match(lines.at(-2), /^ {2}Lines 1–7 of \d+ · scroll to read the rest$/);
  assert.equal(lines.at(-1).trim(), '[Ask agent]  [Later]  [Dismiss]');
  // Scrolling to the end shows every line of the explanation and then the evidence.
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    lines = widget.render(100);
    assert.equal(lines.length, 10);
    lines.slice(1, -2).forEach((line) => seen.add(line.trim()));
    assert.deepEqual(wheel(3), { handled: true });
  }
  for (const point of points) assert.ok(seen.has(point), `never showed ${point}`);
  assert.equal(lines.at(-3).trim(), 'Evidence: receipt.txt');
  const [, last, total] = /Lines \d+–(\d+) of (\d+)/.exec(lines.at(-2));
  assert.equal(last, total);
  wheel(-1000);
  assert.equal(widget.render(100)[1].trim(), 'Point 1.');
  // A terminal with room shows it all, and the wheel is left to the conversation above.
  terminal.rows = 200;
  lines = widget.render(100);
  assert.ok(lines.length > 60 && !lines.some((line) => line.includes('scroll to read the rest')));
  assert.equal(wheel(3), undefined);

  // The keyboard screen fits the same way: /ysk, then Explain.
  terminal.rows = 20;
  ctx.ui.select = async (_title, options) => options[0];
  let renders = 0;
  ctx.ui.custom = async (factory) => new Promise((done) => {
    const screen = factory({ terminal, requestRender: () => { renders++; } }, theme, null, done);
    const where = () => screen.render(100).find((line) => line.includes('to read the rest')).trim();
    assert.equal(screen.render(100).length, 8);
    assert.equal(where().replace(/of \d+/, 'of N'), 'Lines 1–5 of N · ↑↓ to read the rest');
    assert.equal(screen.render(100).at(-1).trim(), '[2 Ask agent]  [3 Later]  [0 Dismiss]');
    screen.handleInput('\u001b[B');
    screen.handleInput('\u001b[B');
    assert.match(where(), /^Lines 3–7 /);
    for (let i = 0; i < 5; i++) screen.handleInput('\u001b[A');
    assert.match(where(), /^Lines 1–5 /);
    assert.equal(renders, 7);
    screen.handleInput('0');
  });
  await command('', ctx);
  handlers.get('session_shutdown')({}, ctx);
});
