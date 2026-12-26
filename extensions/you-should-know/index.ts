// You Should Know: a port of Claude Code's built-in `cc-plugin-you-should-know` mod (v2.1.287).
//
// Every 6th turn of an agent run, fork the live conversation via turn_end's
// `context.llmMessages`, select a side model, append the detect prompt and ask whether
// there's something the user should know but probably missed. Most of the time the answer is
// `learn: none`. When it isn't, show a note above the editor. Respond with /ysk (or alt+shift+y).
// In fullscreen mode, click a note to read its explanation under its line and answer it with buttons.
//
// Reference (extracted from the Claude Code binary): ~/.pi/agent/reference/you-should-know/
//
// Outside the terminal UI (RPC clients such as T3 Code) there is no widget or custom component.
// Each note is sent once as a notify, `[ysk:<id>] <tag> · <line> (<evidence>)` followed by its
// explanation, for the client to show and answer itself. The client reports each answer back
// with `/ysk answer <id> <action>`.

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync, renameSync, unlinkSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Context, Message } from "@earendil-works/pi-ai";
import { DynamicBorder, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { Container, Markdown, matchesKey, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

// ---- constants copied from the CC mod ----
const CHECK_EVERY_STEPS = 6; // var kr=6
const PROMPTS_SURVIVED = 2; // var Tr=2: a note survives this many user prompts
const MAX_SKIP = 16; // var dt=16
const FREE_IGNORES = 2; // var ut=2
const HISTORY_MAX = 50; // var $t=50
const MAX_NOTES = 5; // local: notes queue until answered; new notes wait while the queue is full
const UNDO_MS = 5000; // agent-default (not a user rule): 2026-10-05. How long "Dismissed · Undo" stays after a click.
// agent-default (not a user rule): 2026-11-29. Rows an open note leaves for everything else around
// the editor (the status line, other widgets, the editor, the footer) and a line of conversation.
// Pi cuts off what that area cannot fit, so a taller note would lose its last lines and its buttons.
// Its explanation scrolls instead, in at least MIN_BODY rows.
const ROWS_FOR_REST = 10;
const MIN_BODY = 3;
const backoff = (ignoredInARow: number) =>
	ignoredInARow <= FREE_IGNORES ? 0 : Math.min(MAX_SKIP, 2 ** (ignoredInARow - FREE_IGNORES - 1)); // kn()

const HERE = dirname(fileURLToPath(import.meta.url));
const DETECT_TEMPLATE = readFileSync(join(HERE, "detect-prompt.md"), "utf8");
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
const CONFIG_FILE = join(AGENT_DIR, "you-should-know", "config.json");
const STATE_FILE = join(AGENT_DIR, "you-should-know", "state.json");
const LOG_FILE = join(AGENT_DIR, "you-should-know", "checks.jsonl");
const WIDGET = "you-should-know";
const DEBUG = !!process.env.YSK_DEBUG;

// ---- herdr subagent relay ----
// A herdr child gets PI_SUBAGENT_ACTIVITY_FILE=<parentSessionDir>/artifacts/<parentSessionId>/subagent-activity/<id>.json
// (pi-herdr-subagents activity.ts getSubagentActivityFile). The child drops notes into a sibling inbox;
// the parent watches its own <sessionDir>/artifacts/<sessionId>/you-should-know-inbox/ and shows them.
const INBOX = "you-should-know-inbox";
const CHILD_ACTIVITY = process.env.PI_SUBAGENT_ACTIVITY_FILE?.trim();
// The activity file is either <artifactDir>/subagent-activity/<id>.json or, from the harness
// driver, <artifactDir>/subagent-activity-<id>.json. Either way the inbox sits in <artifactDir>.
const CHILD_ARTIFACT_DIR = CHILD_ACTIVITY
	? basename(dirname(CHILD_ACTIVITY)) === "subagent-activity" ? dirname(dirname(CHILD_ACTIVITY)) : dirname(CHILD_ACTIVITY)
	: undefined;
const CHILD_INBOX = CHILD_ARTIFACT_DIR ? join(CHILD_ARTIFACT_DIR, INBOX) : undefined;
const CHILD_NAME = process.env.PI_SUBAGENT_NAME?.trim() || process.env.PI_SUBAGENT_ID?.trim() || "subagent";

// ---- prompts (verbatim from the CC mod) ----
const PREAMBLE = DETECT_TEMPLATE.slice(0, DETECT_TEMPLATE.indexOf("</system-reminder>") + "</system-reminder>".length);

const list = (xs: string[]) => (xs.length > 0 ? xs.map((x) => `- ${x}`).join("\n") : "(nothing yet)"); // ft()
// ---- local additions: timing, and settling notes the main agent has dealt with ----
// A check runs every few steps, so it often sees something the agent has only just read and
// is about to handle itself. Each later check (and one pass when the run ends) is asked which
// waiting notes the agent has since dealt with, and those leave the screen.
type Waiting = { label: string; id: string; line: string; age: string };
const waitingList = (ws: Waiting[]) => ws.map((w) => `- ${w.label} (${w.age}): ${w.line}`).join("\n");
const TIMING_RULE =
	"\n\n## Timing\n\nYou are asked after every few steps of the main agent's work, so you will often see something the agent has only just come across. If your topic first appears in the agent's most recent step (for example a tool result it has just read) and the agent has not yet responded to it, answer learn: none. You will be asked again after a few more steps, when you can see whether the agent dealt with it.";
const SETTLED_RULE =
	"A waiting note is settled when, after it was raised, the main agent dealt with it: it investigated, fixed or reverted the thing, made a deliberate decision about it, or told the user the same point plainly in its own words. A note is also settled when it is no longer true. Mentioning the topic in passing does not settle it. When unsure, leave the note waiting.";
const SETTLED_FORMAT = "settled: <labels of the settled notes separated by commas, or none>";
const detectPrompt = (seen: string[], waiting: Waiting[] = [], queueFull = false) =>
	DETECT_TEMPLATE.replace("{{SEEN}}", list(seen)) + // dn()
	TIMING_RULE +
	(waiting.length === 0
		? ""
		: `\n\n## Notes already waiting for the user\n\nThese notes are on the user's screen, unanswered:\n${waitingList(waiting)}\n\n${SETTLED_RULE}\n\nBefore the learn line, add one line:\n${SETTLED_FORMAT}` +
			(queueFull ? "\n\nThe user already has as many waiting notes as they can take, so answer learn: none this time." : ""));
const settlePrompt = (waiting: Waiting[]) =>
	`${PREAMBLE}\nAnswer straight away: do not think it over first, do not call any tool.\nThe main agent has just finished its work for now. These notes are waiting for the user, unanswered:\n${waitingList(waiting)}\n\n${SETTLED_RULE}\n\nOutput exactly one line:\n${SETTLED_FORMAT}`;

const explainPrompt = (line: string) =>
	`${PREAMBLE}\nAnswer straight away: do not think it over first, do not call any tool.\nThe person watching you work said yes to: "${line}"\n` +
	"Write for someone smart who knows nothing about this code and is context-switching constantly: assume they remember no term and no detail from earlier. One idea only. " +
	"At most 100 words; fewer when the thing needs no introduction." +
	'\nShape:\n1. A title line: `**` two to six plain words that state the point `**`.\n2. First sentence: what the thing IS, in everyday words, with a tiny example of what it does or produces (e.g. "a health check is a step that asks each server one question on a timer and saves the answer, like "are you still up? yes/no""). Never open with a name they have not used; never assume they know what it is.\n3. Then the before/after or the two options as two short lines, using their own numbers and names ("list it once at the top \u2192 asked 1\u00d7 \u2026 inside each job \u2192 asked 3\u00d7"). If, and only if, a small ASCII sketch shows this better than two lines of text, put one in a ``` fenced block, at most 60 characters wide and 6 lines tall; otherwise no sketch.\n4. Then the concrete consequence in their terms (a count, a cost, a wrong number they would have reported) and, last, the choice they are making, in one sentence.\nNo analogy unless it is genuinely clearer than the example, and never both. Any code name appears only after its everyday description, in backticks. Never coin a term or nickname. No headings other than the title, no bullets, no "in summary". Short words, short sentences.' +
	"\nOutput only the explanation."; // mn()

// ---- persistent state (across sessions, like CC's plugin store) ----
type State = { enabled: boolean; seen: string[]; ignoredInARow: number; skip: number };
function atomicJson(file: string, value: unknown) {
	mkdirSync(dirname(file), { recursive: true });
	const temporary = file + ".tmp-" + process.pid;
	try {
		writeFileSync(temporary, JSON.stringify(value, null, 2));
		renameSync(temporary, file);
	} finally { rmSync(temporary, { force: true }); }
}
function loadState(): State {
	const saved: Partial<State> = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {};
	return {
		enabled: saved.enabled ?? true,
		seen: saved.seen ?? [],
		ignoredInARow: saved.ignoredInARow ?? 0,
		skip: saved.skip ?? 0,
	};
}
function saveState(s: State) {
	atomicJson(STATE_FILE, s);
}
function log(entry: Record<string, unknown>) {
	try {
		mkdirSync(dirname(LOG_FILE), { recursive: true });
		appendFileSync(LOG_FILE, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
	} catch {}
}

// ---- output parsing (the CC mod's Cr()) ----
// `hold` takes a note out of the queue without losing it: "later" was set aside by the user,
// "sending" was asked during compaction and goes to the agent when that finishes.
type Tag = "You should know" | "Heads up";
type Note = { id: string; line: string; tag: Tag; evidence?: string; explanation?: string; from?: string; shownAt: number; promptsSurvived: number; step?: number; hold?: "later" | "sending" };
type Parsed = { kind: "none" } | { kind: "parse_failed" } | { kind: "line"; line: string; tag: Tag; evidence?: string; explanation?: string };
const strip = (s: string) => s.replace(/^[\s>*_`"'\u201C\u201D\u2018\u2019-]+/, "");
function parse(text: string): Parsed {
	const lines = text.split("\n");
	const li = lines.findIndex((l) => /^learn\s*:/i.test(strip(l)));
	if (li === -1) return { kind: "parse_failed" };
	const line = strip(lines[li]).replace(/^learn\s*:\s*/i, "").replace(/[*_`\s]+$/, "").trim();
	if (line === "" || /^none\.?$/i.test(line)) return { kind: "none" };
	const ti = lines.findIndex((l, i) => i > li && /^tag\s*:/i.test(strip(l)));
	const tag: Tag = ti !== -1 && /heads[\s-]*up/i.test(lines[ti]) ? "Heads up" : "You should know";
	const ei = lines.findIndex((l, i) => i > li && /^explain\s*:/i.test(strip(l)));
	const vi = lines.findIndex((l, i) => i > li && (ei === -1 || i < ei) && /^evidence\s*:/i.test(strip(l)));
	const ev = vi === -1 ? "" : strip(lines[vi]).replace(/^evidence\s*:\s*/i, "").trim();
	const evidence = ev && !/^none\.?$/i.test(ev) ? ev : undefined;
	let explanation: string | undefined;
	if (ei !== -1) {
		const first = strip(lines[ei]).replace(/^explain\s*:\s*/i, "");
		explanation = [first, ...lines.slice(ei + 1)].join("\n").trim() || undefined;
	}
	return { kind: "line", line, tag, evidence, explanation };
}
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); // Co()
/** The waiting notes a side answer marks as settled, by their `#n` labels. */
function parseSettled(text: string, waiting: Waiting[]): string[] {
	const line = text.split("\n").map(strip).find((l) => /^settled\s*:/i.test(l));
	if (!line) return [];
	const labels = new Set([...line.matchAll(/#(\d+)/g)].map((m) => `#${m[1]}`));
	return waiting.filter((w) => labels.has(w.label)).map((w) => w.id);
}

// ---- clickable buttons (fullscreen mouse) ----
type Button<A extends string> = { label: string; action: A; dim?: boolean };
type Hit<A extends string> = { x0: number; x1: number; action: A };
/** Lays buttons out left to right after `indent` columns, wrapping when they do not fit, and records where each one landed. */
function layoutButtons<A extends string>(buttons: Button<A>[], width: number, indent: number, theme: Theme) {
	const lines: string[] = [];
	const hits: Hit<A>[][] = [];
	let line = " ".repeat(indent);
	let x = indent;
	let row: Hit<A>[] = [];
	for (const b of buttons) {
		const text = `[${b.label}]`;
		const w = visibleWidth(text);
		if (row.length > 0 && x + 2 + w > width) {
			lines.push(truncateToWidth(line, width, ""));
			hits.push(row);
			line = " ".repeat(indent);
			x = indent;
			row = [];
		}
		if (row.length > 0) {
			line += "  ";
			x += 2;
		}
		row.push({ x0: x, x1: x + w, action: b.action });
		line += theme.fg(b.dim ? "dim" : "accent", text);
		x += w;
	}
	lines.push(truncateToWidth(line, width, ""));
	hits.push(row);
	return { lines, hits };
}
/** The button under a left click, if any. Presses and drags are left alone so text selection keeps working. */
const clicked = <A extends string>(row: Hit<A>[] | undefined, e: TuiMouseEvent) =>
	e.type === "click" && e.button === "left" ? row?.find((h) => e.x >= h.x0 && e.x < h.x1)?.action : undefined;
class ButtonRow<A extends string> implements Component {
	private hits: Hit<A>[][] = [];
	private buttons: Button<A>[];
	private theme: Theme;
	private onPress: (action: A) => void;
	constructor(buttons: Button<A>[], theme: Theme, onPress: (action: A) => void) {
		this.buttons = buttons;
		this.theme = theme;
		this.onPress = onPress;
	}
	render(width: number) {
		const laid = layoutButtons(this.buttons, width, 1, this.theme);
		this.hits = laid.hits;
		return laid.lines;
	}
	handleMouse(e: TuiMouseEvent) {
		const action = clicked(this.hits[e.y], e);
		if (!action) return undefined;
		this.onPress(action);
		return { handled: true };
	}
	invalidate() {}
}

/** At most `room` of `lines`, starting at line `top`. When some are hidden, the last line shown says which ones are on screen. */
function windowed(lines: string[], room: number, top: number, indent: number, how: string, theme: Theme) {
	if (lines.length <= room) return { lines, top: 0, max: 0 };
	const shown = room - 1;
	const max = lines.length - shown;
	const at = Math.max(0, Math.min(max, top));
	const where = `Lines ${at + 1}\u2013${at + shown} of ${lines.length} \u00b7 ${how}`;
	return { lines: [...lines.slice(at, at + shown), " ".repeat(indent) + theme.fg("dim", where)], top: at, max };
}
/** Rows an explanation may take, given the other lines its note or screen shows. */
const bodyRoom = (terminalRows: number, otherLines: number) => Math.max(MIN_BODY, terminalRows - ROWS_FOR_REST - otherLines);

/** Evidence that starts with an existing file (`src/a.ts:12 ...`) gets a terminal link to that file. */
function linkEvidence(evidence: string, cwd: string) {
	const m = /^([^\s,;()]+?)(:\d+(?:[:-]\d+)?)?(?=$|[\s,;)])/.exec(evidence);
	if (!m) return evidence;
	const path = m[1].replace(/^~(?=\/)/, homedir());
	const file = isAbsolute(path) ? path : resolve(cwd, path);
	try {
		if (!statSync(file).isFile()) return evidence;
	} catch {
		return evidence;
	}
	return `\x1b]8;;${pathToFileURL(file).href}\x1b\\${m[0]}\x1b]8;;\x1b\\${evidence.slice(m[0].length)}`;
}

type Act = "explain" | "ask" | "later" | "dismiss" | "undo" | "more";
/** A note's answers. A note set aside has no Later; one being sent can only be dismissed. */
const answerButtons = (n: Note, dismiss: string): Button<"ask" | "later" | "dismiss">[] => [
	...(n.hold === "sending" ? [] : [{ label: "Ask agent", action: "ask" as const }]),
	...(n.hold ? [] : [{ label: "Later", action: "later" as const, dim: true }]),
	{ label: dismiss, action: "dismiss", dim: true },
];
const RETRY_BUTTONS: Button<"explain">[] = [{ label: "Try again", action: "explain" }];
// The keyboard explanation screen: the same choices, labelled with their keys.
const EXPLAIN_SCREEN_BUTTONS: Button<"chat" | "later" | "dismiss">[] = [
	{ label: "2 Ask agent", action: "chat" },
	{ label: "3 Later", action: "later", dim: true },
	{ label: "0 Dismiss", action: "dismiss", dim: true },
];

// Provider payloads keep their other fields when spread; only these fields are inspected.
type WireBlock = { type: string; cache_control?: object };
type WireMessage = { role?: string; content?: string | WireBlock[] | null };
type Payload = { model: string; messages?: WireMessage[]; input?: unknown[] };
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";
function payload(value: unknown): Payload | undefined {
	if (!isObject(value) || typeof value.model !== "string") return;
	if (Array.isArray(value.input)) return value as Payload;
	if (Array.isArray(value.messages) && value.messages.every((m: unknown) => isObject(m) &&
		(m.content == null || typeof m.content === "string" || Array.isArray(m.content) &&
			m.content.every((b: unknown) => isObject(b) && typeof b.type === "string")))) return value as Payload;
}
/**
 * Where a check's own copy of the conversation meets the main request: the latest item both hold.
 * The two are not compared from the start, because the main request can differ from the copy
 * anywhere before that point: a provider may put items in front that the copy's conversion does
 * not make (the Codex provider declares the tools in a leading item; the Anthropic OAuth fix moves
 * the system prompt into a message), and an extension may have changed a message on its way out
 * (a subagent's completion notice is added to the tool result it arrived with). Everything up to
 * the meeting point is taken from main as sent; only what follows it comes from the copy.
 *
 * `before` is the question's place in the copy: it and anything after it never match. Identical
 * items are paired in order of appearance.
 */
function meet<T>(main: readonly T[], fork: readonly T[], before: number, key: (item: T) => unknown): { main: number; fork: number } | undefined {
	const numbered = (items: readonly T[]) => {
		const seen = new Map<string, number>();
		return items.map((item) => {
			const text = JSON.stringify(key(item));
			const nth = (seen.get(text) ?? 0) + 1;
			seen.set(text, nth);
			return `${nth}:${text}`;
		});
	};
	const inFork = new Map(numbered(fork.slice(0, before)).map((text, index) => [text, index]));
	const mainKeys = numbered(main);
	for (let i = mainKeys.length - 1; i >= 0; i--) {
		const j = inFork.get(mainKeys[i]);
		if (j !== undefined) return { main: i, fork: j };
	}
}

type Aligned =
	| { align: { aligned: false; why: string }; payload?: never; copiedMain?: never }
	| { align: { aligned: true } & (
		{ format: "messages"; mainLen: number; forkLen: number; lead: number; common: number } |
		{ format: "responses"; mainLen: number; forkLen: number; lead: number; common: number }
	); payload: Payload; copiedMain?: Payload };

// Each side request is recorded in the session as usage plus a `side-call` entry of this kind.
type SideCallKind = "you_should_know_check" | "you_should_know_settle" | "you_should_know_explain";
// The Claude Code adapter's API id (pi-claude-code model-catalog API_ID).
const CLAUDE_CODE_API = "claude-code-stream-json";

// Older RPC clients still send "knew"; it now only dismisses the note.
const CLIENT_ANSWERS = new Map([
	["knew", "dismiss"], ["dismiss", "dismiss"], ["learn", "learn_more"], ["send", "chat"],
]);

export default function (pi: ExtensionAPI) {
	let state = loadState();
	let notes: Note[] = []; // oldest first; /ysk and alt+x act on current(): the open note, else the first one not on hold
	// Fullscreen mouse: which note is open under its line, how far its explanation is scrolled,
	// the explanation of each note opened so far, and the last undoable answer.
	let expandedId: string | undefined;
	let bodyTop = 0;
	type View =
		| { status: "writing" }
		| { status: "failed"; error: string }
		| { status: "shown"; md: Markdown };
	const views = new Map<string, View>();
	let undo: { note: Note; index: number; timer: ReturnType<typeof setTimeout> } | undefined;
	const queued = () => notes.filter((n) => !n.hold);
	const current = (): Note | undefined => notes.find((n) => n.id === expandedId) ?? queued()[0];
	// Whether an agent run is active. Pi accepts a message during a run or when idle, but rejects it
	// during /compact and branch summaries, when it is neither.
	let running = false;
	let sendTimer: ReturnType<typeof setInterval> | undefined;
	let answered = new Map<string, Note>();
	let inFlight: AbortController | undefined;
	let inFlightTask: Promise<void> | undefined;
	// Counts user prompts and session changes (CC's turnId): a side answer asked before the latest one is stale.
	let promptCounter = 0;
	let checks = 0;
	// Steps seen this process, and the step the last side request looked at. A note remembers
	// the step it was raised at, so a later request can tell how long it has been waiting.
	let turnCount = 0;
	let askedAtTurn = 0;
	// The terminal widget shows one note; "N more waiting" opens the rest.
	let showAll = false;

	// Same model and thinking reuse main's cache; explicit routes retain their provider.
	const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
	const isMain = (ctx: ExtensionContext, model: { provider: string; id: string } | undefined) =>
		!!model && model.provider === ctx.model?.provider && model.id === ctx.model?.id;
	const pickModel = (ctx: ExtensionContext) => {
		const id = ctx.model?.id.split("/").at(-1) ?? "";
		const family = /^gpt-/i.test(id) ? "gpt" : /^claude-fable(?:-|$)/i.test(id) ? "fable" : undefined;
		const config: unknown = existsSync(CONFIG_FILE) ? JSON.parse(readFileSync(CONFIG_FILE, "utf8")) : {};
		if (!isObject(config)) throw new Error("Invalid YSK config: " + CONFIG_FILE);
		const route = family ? config[family] : undefined;
		if (route !== undefined && !isObject(route)) throw new Error("Invalid YSK route: " + CONFIG_FILE);
		const level = route?.thinking;
		const thinking = thinkingLevels.find((value) => value === level);
		if (level !== undefined && thinking === undefined) throw new Error("Invalid YSK thinking level in " + CONFIG_FILE);
		const override = process.env.YSK_MODEL?.trim();
		if (!override && !route) return { model: ctx.model, thinking: undefined };
		const requested = override || route?.model || (ctx.model && `${ctx.model.provider}/${ctx.model.id}`);
		if (typeof requested !== "string" || !requested.includes("/")) throw new Error("YSK model must be provider/model-id");
		const at = requested.indexOf("/");
		const model = ctx.modelRegistry.find(requested.slice(0, at), requested.slice(at + 1));
		if (!model) throw new Error(`YSK model not found: ${requested}`);
		// A route to the main model at the main level is the cached same-model request.
		if (isMain(ctx, model) && (thinking === undefined || thinking === pi.getThinkingLevel())) return { model, thinking: undefined };
		return { model, thinking };
	};

	const notesFile = (ctx: ExtensionContext) =>
		ctx.sessionManager.getSessionDir()
			? join(ctx.sessionManager.getSessionDir(), "artifacts", ctx.sessionManager.getSessionId(), "you-should-know.json")
			: undefined;
	const persistNotes = (ctx: ExtensionContext) => {
		const file = notesFile(ctx);
		if (file) atomicJson(file, { notes, answered: [...answered] });
	};

	const render = (ctx: ExtensionContext) => {
		persistNotes(ctx);
		if (ctx.mode !== "tui") return;
		if (notes.every((n) => n === current())) showAll = false;
		if (notes.length === 0 && !undo) {
			ctx.ui.setWidget(WIDGET, undefined);
			return;
		}
		ctx.ui.setWidget(WIDGET, (tui, theme) => notesWidget(ctx, tui, theme));
	};

	// The current note on one line, then a count of the others ("2 more waiting · 1 for later");
	// clicking that shows every note (no key hint line: alt+x dismisses, /ysk or alt+shift+y responds).
	// In fullscreen mode each note ends with [Ask agent] [Later] [×]; clicking its text opens it to show
	// its explanation, then the evidence, then the same answers. An explanation too long for
	// the terminal scrolls with the mouse wheel; the note's line and the buttons stay on screen.
	type Row = { note?: Note; hits?: Hit<Act>[]; opens?: boolean };
	const notesWidget = (ctx: ExtensionContext, tui: TUI, theme: Theme): Component => {
		let rows: Row[] = [];
		let bodyMax = 0;
		return {
			render(width: number) {
				const lines: string[] = [];
				rows = [];
				let body: { at: number; length: number } | undefined;
				const add = (ls: string[], row: Row) => {
					for (const l of ls) {
						lines.push(truncateToWidth(l, width, ""));
						rows.push(row);
					}
				};
				const lead = current();
				const items: (Note | undefined)[] = showAll ? [...queued(), ...notes.filter((n) => n.hold)] : lead ? [lead] : [];
				if (undo) items.splice(showAll ? Math.min(undo.index, items.length) : items.length, 0, undefined);
				for (const n of items) {
					if (!n) {
						const prefix = "  " + theme.fg("dim", "Dismissed \u00b7 ");
						const x0 = visibleWidth(prefix);
						add([prefix + theme.fg("accent", "Undo")], { hits: [{ x0, x1: x0 + 4, action: "undo" }] });
						continue;
					}
					const on = n === lead;
					const mark = on ? theme.fg("accent", "\u2726 ") : theme.fg("dim", "\u2727 ");
					const tag = on ? theme.fg("accent", theme.bold(n.tag)) : theme.fg("dim", n.tag);
					const from = n.from ? theme.fg("dim", ` (${n.from})`) : "";
					const text = mark + tag + from + theme.fg("dim", " \u00b7 ") + n.line +
						(n.hold ? theme.fg("dim", n.hold === "later" ? " (for later)" : " (sends after compaction)") : "");
					// The text wraps at full width. The buttons follow its last line when they fit there,
					// otherwise they get a line of their own.
					const wrapped = wrapTextWithAnsi(text, width);
					const last = wrapped.at(-1)!;
					const x = visibleWidth(last);
					const buttons = layoutButtons(answerButtons(n, "\u00d7"), width, 2, theme);
					if (buttons.lines.length === 1 && x + visibleWidth(buttons.lines[0]) <= width) {
						add(wrapped.slice(0, -1), { note: n, opens: true });
						add([last + buttons.lines[0]], { note: n, opens: true, hits: buttons.hits[0].map((h) => ({ ...h, x0: h.x0 + x, x1: h.x1 + x })) });
					} else {
						add(wrapped, { note: n, opens: true });
						buttons.lines.forEach((l, i) => add([l], { note: n, hits: buttons.hits[i] }));
					}
					const v = views.get(n.id);
					if (n.id !== expandedId || !v) continue;
					const at = lines.length;
					if (v.status === "shown") add([...v.md.render(width)], {});
					if (v.status === "failed") add(wrapTextWithAnsi("  " + theme.fg("error", v.error), width), {});
					if (v.status === "writing") add(["  " + theme.fg("dim", "Writing\u2026")], {});
					if (n.evidence) add(wrapTextWithAnsi("  " + theme.fg("dim", "Evidence: " + linkEvidence(n.evidence, ctx.cwd)), width), {});
					body = { at, length: lines.length - at };
					if (v.status === "writing") continue;
					const laid = layoutButtons(v.status === "shown" ? answerButtons(n, "Dismiss") : RETRY_BUTTONS, width, 2, theme);
					laid.lines.forEach((l, i) => add([l], { note: n, hits: laid.hits[i] }));
				}
				const rest = notes.filter((n) => n !== lead);
				if (rest.length > 0) {
					const counts = ([[undefined, "more waiting"], ["later", "for later"], ["sending", "sending after compaction"]] as const)
						.map(([hold, what]) => ({ count: rest.filter((n) => n.hold === hold).length, what }))
						.filter(({ count }) => count > 0);
					const label = showAll ? (lead ? "Show one" : "Hide") : counts.map(({ count, what }) => `${count} ${what}`).join(" \u00b7 ");
					add(["  " + theme.fg("dim", label)], { hits: [{ x0: 2, x1: 2 + visibleWidth(label), action: "more" }] });
				}
				bodyMax = 0;
				if (body) {
					const room = bodyRoom(tui.terminal.rows, lines.length - body.length);
					const part = windowed(lines.slice(body.at, body.at + body.length), room, bodyTop, 2, "scroll to read the rest", theme);
					bodyTop = part.top;
					bodyMax = part.max;
					lines.splice(body.at, body.length, ...part.lines);
					rows.splice(body.at, body.length, ...part.lines.map(() => ({})));
				}
				return lines;
			},
			handleMouse(e: TuiMouseEvent) {
				if (e.type === "wheel" && bodyMax > 0) {
					bodyTop = Math.max(0, Math.min(bodyMax, bodyTop + (e.wheelDelta ?? 0)));
					return { handled: true };
				}
				const row = rows[e.y];
				if (!row) return undefined;
				const action = clicked(row.hits, e);
				if (action) {
					void act(ctx, action, row.note);
					return { handled: true };
				}
				if (row.note && row.opens && e.type === "click" && e.button === "left") {
					const n = row.note;
					expandedId = expandedId === n.id ? undefined : n.id;
					bodyTop = 0;
					if (expandedId) {
						engage();
						log({ event: "expand", via: "mouse", line: n.line, msToAnswer: Date.now() - n.shownAt });
						void explain(ctx, n);
					} else render(ctx);
					return { handled: true };
				}
				return undefined;
			},
			invalidate() {
				for (const v of views.values()) if (v.status === "shown") v.md.invalidate();
			},
		};
	};

	const clearNotes = (ctx: ExtensionContext) => {
		notes = notes.filter((n) => n.hold === "sending");
		expandedId = undefined;
		views.clear();
		render(ctx);
	};

	// Any answer, or opening a note, counts as paying attention: checks go back to full frequency.
	const engage = () => {
		state.ignoredInARow = 0;
		state.skip = 0;
		saveState(state);
	};

	/** Take a note off the list. A mouse dismiss can be undone for a few seconds. */
	function removeNote(ctx: ExtensionContext, n: Note, undoable = false) {
		const index = notes.indexOf(n);
		notes = notes.filter((x) => x !== n);
		views.delete(n.id);
		if (expandedId === n.id) expandedId = undefined;
		if (undo) clearTimeout(undo.timer);
		undo = undefined;
		if (undoable) {
			const timer = setTimeout(() => {
				undo = undefined;
				render(ctx);
			}, UNDO_MS);
			timer.unref();
			undo = { note: n, index, timer };
		}
		engage();
		render(ctx);
	}

	/** Keep a note, but out of the queue, so the next one shows. */
	function holdNote(ctx: ExtensionContext, n: Note, hold: "later" | "sending") {
		n.hold = hold;
		notes = [...notes.filter((x) => x !== n), n];
		if (expandedId === n.id) expandedId = undefined;
		engage();
		render(ctx);
	}

	/** Send a note to the agent. While Pi cannot take a message, the note stays, and is sent as soon as it can. */
	function ask(ctx: ExtensionContext, n: Note) {
		if (running || ctx.isIdle()) {
			removeNote(ctx, n);
			chatInMain(n, n.explanation);
			return;
		}
		holdNote(ctx, n, "sending");
		// Pi has no event for when it accepts messages again: session_compact fires just before that.
		// agent-default (not a user rule): 2026-12-22. How often to look.
		sendTimer ??= setInterval(() => sendHeld(ctx), 250);
		sendTimer.unref?.();
	}
	function sendHeld(ctx: ExtensionContext) {
		if (!running && !ctx.isIdle()) return;
		clearInterval(sendTimer);
		sendTimer = undefined;
		const ready = notes.filter((n) => n.hold === "sending");
		if (ready.length === 0) return;
		notes = notes.filter((n) => n.hold !== "sending");
		for (const n of ready) {
			views.delete(n.id);
			if (expandedId === n.id) expandedId = undefined;
			chatInMain(n, n.explanation);
		}
		render(ctx);
	}
	pi.on("agent_start", () => { running = true; });
	pi.on("agent_settled", () => { running = false; });

	/** The notes a side request is asked about, labelled `#1`, `#2`... with how long each has waited. */
	const waitingNotes = (): Waiting[] =>
		notes.filter((n) => n.hold !== "sending").map((n, i) => ({
			label: `#${i + 1}`,
			id: n.id,
			line: n.line,
			age: n.step === undefined ? "raised in an earlier session" : n.step === turnCount ? "raised just now" : `raised ${turnCount - n.step} steps ago`,
		}));

	/** The main agent dealt with these notes itself: take them off the screen. The note the user has open stays. */
	function settle(ctx: ExtensionContext, ids: string[], via: "check" | "end") {
		const gone = notes.filter((n) => ids.includes(n.id) && n.id !== expandedId && n.hold !== "sending");
		if (gone.length === 0) return;
		notes = notes.filter((n) => !gone.includes(n));
		for (const n of gone) {
			views.delete(n.id);
			log({ event: "settled", via, line: n.line, msShown: Date.now() - n.shownAt });
		}
		render(ctx);
	}

	async function act(ctx: ExtensionContext, a: Act, n?: Note) {
		if (a === "undo") {
			if (!undo) return;
			const { note, index, timer } = undo;
			clearTimeout(timer);
			undo = undefined;
			notes.splice(Math.min(index, notes.length), 0, note);
			log({ event: "undo", answer: "dismiss", via: "mouse", line: note.line });
			return render(ctx);
		}
		if (a === "more") {
			showAll = !showAll;
			return render(ctx);
		}
		if (!n || !notes.includes(n)) return;
		if (a === "explain") return explain(ctx, n);
		const explained = views.get(n.id)?.status === "shown";
		// The agent is sent the explanation the note shows when it is open.
		if (a === "ask") ask(ctx, n);
		else if (a === "later") holdNote(ctx, n, "later");
		else removeNote(ctx, n, true);
		log({ event: "answer", answer: a === "ask" ? "chat" : a, via: "mouse", explained, line: n.line, msToAnswer: Date.now() - n.shownAt });
	}

	/** Show an open note's explanation. The check writes one with nearly every note; a note without one gets it written now and keeps it. */
	async function explain(ctx: ExtensionContext, n: Note) {
		const was = views.get(n.id)?.status;
		if (was !== "shown" && was !== "writing") {
			let error = "No explanation came back.";
			if (!n.explanation) {
				const writing: View = { status: "writing" };
				views.set(n.id, writing);
				render(ctx);
				try {
					n.explanation = (await fork(ctx, lastLlmMessages, explainPrompt(n.line), new AbortController().signal, "you_should_know_explain")).text || undefined;
				} catch (err) {
					error = `Couldn’t write that explanation: ${err}`;
				}
				if (views.get(n.id) !== writing) return;
			}
			views.set(n.id, n.explanation
				? { status: "shown", md: new Markdown(n.explanation, 2, 0, getMarkdownTheme()) }
				: { status: "failed", error });
		}
		render(ctx);
	}

	async function fork(ctx: ExtensionContext, llmMessages: Message[], prompt: string, signal: AbortSignal, kind: SideCallKind) {
		const { model, thinking } = pickModel(ctx);
		if (!model) throw new Error("no model");
		const same = isMain(ctx, model) && thinking === undefined;
		// Taken at launch: the side call belongs to this session and follows this message.
		const epoch = sessionEpoch;
		const parentTurnId = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "message")?.id;
		const t0 = Date.now();
		const messages = [
			...llmMessages,
			{ role: "user" as const, content: [{ type: "text" as const, text: prompt }], timestamp: Date.now() },
		];
		const hasSystem = llmMessages[0]?.role === "system";
		const context: Context = { messages, ...(hasSystem ? {} : { systemPrompt: ctx.getSystemPrompt() }) };
		let aligned: Aligned | undefined;
		const options = {
			// Claude Code keeps one running process per session ID. A side call that named the
			// session would replace the working agent's process, so it runs without one.
			signal, ...(model.api === CLAUDE_CODE_API ? {} : { sessionId: ctx.sessionManager.getSessionId() }),
			onPayload: (p: unknown) => {
				// Cache alignment copies the main request (tools, system, thinking), so it must
				// not overwrite a routed model's converted history or its own thinking setting.
				if (same) aligned = alignWithMain(payload(p), model);
				const sent = aligned?.payload ?? p;
				if (isObject(sent)) forkPayloads.add(sent);
				return aligned?.payload;
			},
		};
		// Anthropic keeps per-session message thread state; a side call must not replace main's.
		const sideOptions = model.api === "anthropic-messages" ? { ...options, disableContinuation: true } : options;
		// The same-model request reuses the main request's payload. Routes use Pi's neutral
		// thinking option, translated by each provider to its native wire format.
		const res = same
			? await ctx.modelRegistry.complete(model, context, sideOptions)
			: await ctx.modelRegistry.streamSimple(model, context, { ...sideOptions, reasoning: thinking === "off" ? undefined : thinking, toolChoice: "none" }).result();
		let cache: { read: number; expected: number; ok: boolean } | undefined;
		const expected = aligned?.copiedMain && cachedByMain.get(aligned.copiedMain);
		if (DEBUG && res.stopReason !== "error" && expected) {
			const read = res.usage.cacheRead;
			cache = { read, expected, ok: read >= expected };
			if (!cache.ok) ctx.ui.notify(
				`you-should-know: a check read ${read} tokens from cache, fewer than the ${expected} the main request had there. Another extension may change requests after this one copies them.`,
				"warning",
			);
		}
		const text = res.content.filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
		// Recorded in this session only; a session switched since launch is not written to.
		if (epoch === sessionEpoch) {
			pi.appendUsage({ kind, provider: model.provider, model: model.id, usage: res.usage });
			pi.appendEntry("side-call", {
				kind, provider: model.provider, model: model.id, parentTurnId,
				latencyMs: Date.now() - t0, response: text, stopReason: res.stopReason,
			});
		}
		const align = aligned?.align ?? { aligned: false as const, why: "independent side request" };
		return { text, usage: res.usage, stopReason: res.stopReason, error: res.errorMessage, provider: model.provider, model: model.id, thinking, cache, align };
	}

	let lastLlmMessages: Message[] = [];
	// Bumped on every session change, so a side call never records into a session it was not launched from.
	let sessionEpoch = 0;

	type CheckDetails = Partial<Omit<Awaited<ReturnType<typeof fork>>, "text">> & { waiting?: number; settled?: number; line?: string };
	// Preserve tools, system and thinking as well as messages for cache reuse.
	let mainPayload: Payload | undefined;
	// The provider and API the main request went to. Two providers can serve one model id in
	// different request formats (claude-code and anthropic), so the id alone does not show
	// that a request can be copied.
	let mainRoute: string | undefined;
	const routeOf = (model: { provider: string; api: string } | undefined) => model && `${model.provider}\n${model.api}`;
	const forkPayloads = new WeakSet<object>();
	pi.on("before_provider_request", (e, ctx) => {
		const p = e.payload;
		if (isObject(p) && forkPayloads.has(p)) return;
		mainPayload = payload(p);
		mainRoute = routeOf(ctx.model);
	});

	// Compare cache usage only when the fork retained the entire main prefix.
	const cachedByMain = new WeakMap<object, number>();
	pi.on("message_end", (e) => {
		const usage = e.message.role === "assistant" ? e.message.usage : undefined;
		if (DEBUG && usage && mainPayload) cachedByMain.set(mainPayload, usage.cacheRead + usage.cacheWrite);
	});

	// Keep main's cache markers: moving them beyond Anthropic's lookback window loses
	// the cached prefix. New messages and the side prompt remain unmarked.
	const alignWithMain = (f: Payload | undefined, model: { provider: string; api: string }): Aligned => {
		const main = mainPayload;
		if (!main || !f) return { align: { aligned: false, why: "no main payload" } };
		if (mainRoute !== routeOf(model)) return { align: { aligned: false, why: "provider differs" } };
		if (main.model !== f.model) return { align: { aligned: false, why: "model differs" } };
		if (main.input && f.input) {
			// Responses-style APIs cache by prefix, so the request must begin with main's items as sent.
			const met = meet(main.input, f.input, f.input.length - 1, (item) => item);
			const align = { aligned: true as const, format: "responses" as const, mainLen: main.input.length, forkLen: f.input.length,
				lead: met ? met.main - met.fork : 0, common: met ? met.fork + 1 : 0 };
			if (!met) return { payload: { ...main, input: f.input }, align };
			// The check only answers in text. Main's tools stay declared, because they are part of
			// the cached prefix, but the model may not call them.
			return { payload: { ...main, input: [...main.input.slice(0, met.main + 1), ...f.input.slice(met.fork + 1)], tool_choice: "none" }, align,
				copiedMain: met.main === main.input.length - 1 ? main : undefined };
		}
		if (!main.messages || !f.messages) return { align: { aligned: false, why: "no message list" } };
		const mainMsgs = main.messages;
		const forkMsgs = f.messages.map(unmark);
		// Claude Code ends a request with its own notes (role "system"), after the question here and
		// after the last cached message in main. Main's are left out; this request's follow the question.
		const question = forkMsgs.findLastIndex((m) => m.role !== "system" && m.role !== "assistant");
		const mainEnd = mainMsgs.findLastIndex((m) => m.role !== "system");
		const met = meet(mainMsgs.slice(0, mainEnd + 1), forkMsgs, question < 0 ? forkMsgs.length - 1 : question, unmark);
		const same = met ? met.main + 1 : 0, common = met ? met.fork + 1 : 0;
		const align = { aligned: true as const, format: "messages" as const, mainLen: mainMsgs.length, forkLen: forkMsgs.length, lead: same - common, common };
		if (!met) return { payload: { ...main, messages: forkMsgs }, align };
		const head = mainMsgs.slice(0, same);
		if (same <= mainEnd && !head.some((m) => Array.isArray(m.content) && m.content.some((b) => b.cache_control))) {
			// Main's marker fell outside the match: put the same marker on the last
			// matching message so Anthropic can still look back to main's cache.
			let marker: object | undefined;
			for (let i = mainMsgs.length - 1; i >= 0 && !marker; i--) {
				const content = mainMsgs[i].content;
				if (Array.isArray(content)) marker = content.find((b) => b.cache_control)?.cache_control;
			}
			const last = unmark(head[same - 1]);
			if (Array.isArray(last.content)) {
				const blocks = last.content.slice();
				const at = blocks.findLastIndex((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
				if (at >= 0) blocks[at] = { ...blocks[at], cache_control: marker ?? { type: "ephemeral" } };
				head[same - 1] = { ...last, content: blocks };
			}
		}
		// Main's own messages (marker included), then the new tail, unmarked.
		return { payload: { ...main, messages: [...head, ...forkMsgs.slice(common)] }, align,
			copiedMain: same === mainEnd + 1 ? main : undefined };
	};
	const unmark = (m: WireMessage): WireMessage =>
		Array.isArray(m.content) ? { ...m, content: m.content.map(({ cache_control: _drop, ...b }) => b) } : m;

	function relayToParent(n: { line: string; tag: Tag; evidence?: string; explanation?: string; from: string }) {
		try {
			mkdirSync(CHILD_INBOX!, { recursive: true });
			const base = join(CHILD_INBOX!, `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
			writeFileSync(base + ".tmp", JSON.stringify(n));
			renameSync(base + ".tmp", base + ".json"); // atomic: parent never reads a half-written note
		} catch (err) {
			log({ event: "relay_failed", error: String(err) });
		}
	}

	// Parent side: pick up notes relayed by herdr subagents.
	const queuedRelays = new Set<string>();
	let inboxTimer: ReturnType<typeof setInterval> | undefined;
	const inboxDir = (ctx: ExtensionContext) =>
		join(ctx.sessionManager.getSessionDir(), "artifacts", ctx.sessionManager.getSessionId(), INBOX);
	function drainInbox(ctx: ExtensionContext) {
		const dir = inboxDir(ctx);
		if (!existsSync(dir)) return;
		const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
		if (files.length === 0) return;
		const delivered = new Set(ctx.sessionManager.getEntries().flatMap((entry) =>
			entry.type === "custom_message" && entry.customType === "you-should-know" &&
			entry.details && typeof entry.details === "object" && "relayId" in entry.details
				? [entry.details.relayId] : []));
		for (const f of files) {
			const path = join(dir, f);
			try {
				if (delivered.has(f)) { unlinkSync(path); queuedRelays.delete(f); continue; }
				if (queuedRelays.has(f)) continue;
				const n = JSON.parse(readFileSync(path, "utf8"));
				if (!n?.line || !state.enabled) continue;
				// Feed it to the parent agent as a message. Busy: steer into the current run.
				// Idle: append to Pi's durable conversation without waking the agent.
				const tag = n.tag === "Heads up" ? "Heads up" : "You should know";
				const body = [`${tag} \u00b7 ${n.line}`, ...(n.evidence ? [`Evidence: ${n.evidence}`] : []), ...(n.explanation ? ["", n.explanation] : [])]
					.join("\n").split("\n").map((l: string) => (l === "" ? ">" : `> ${l}`)).join("\n");
				const idle = ctx.isIdle();
				pi.sendMessage(
					{
						customType: "you-should-know",
						content: `Your subagent "${n.from ?? "subagent"}" raised a note its side agent thinks you (and the user) should know. It's about the subagent's work; you can't see its conversation. Weigh it and act or mention it if it matters:\n${body}`,
						display: true,
						details: { ...n, relayId: f },
					},
					idle ? {} : { deliverAs: "steer" },
				);
				queuedRelays.add(f);
				log({ event: "relayed_in", from: n.from, line: n.line, deliverAs: idle ? "persisted" : "steer" });
			} catch {}
		}
	}

	pi.on("session_start", (_e, ctx) => {
		promptCounter++;
		sessionEpoch++;
		mainPayload = undefined;
		mainRoute = undefined;
		lastLlmMessages = [];
		state = loadState();
		queuedRelays.clear();
		inFlight?.abort();
		inFlight = undefined;
		notes = [];
		answered = new Map();
		expandedId = undefined;
		views.clear();
		if (undo) clearTimeout(undo.timer);
		undo = undefined;
		try {
			const file = notesFile(ctx);
			if (file) {
				const saved: { notes: Note[]; answered: [string, Note | { note: Note }][] } = JSON.parse(readFileSync(file, "utf8"));
				// Step numbers belong to the process that raised the note.
				// One still held for compaction was never sent, so it is a waiting note again.
				notes = saved.notes.map(({ step: _step, hold, ...n }: Note) => (hold === "later" ? { ...n, hold } : n));
				answered = new Map(saved.answered.map(([id, entry]) => [id, "note" in entry ? entry.note : entry]));
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		turnCount = 0;
		askedAtTurn = 0;
		inFlightTask = undefined;
		showAll = false;
		render(ctx);
		if (inboxTimer) clearInterval(inboxTimer);
		inboxTimer = undefined;
		clearInterval(sendTimer);
		sendTimer = undefined;
		if (ctx.hasUI) {
			inboxTimer = setInterval(() => drainInbox(ctx), 2000);
			inboxTimer.unref?.();
		}
	});

	pi.on("session_shutdown", () => {
		promptCounter++;
		sessionEpoch++;
		inFlight?.abort();
		inFlight = undefined;
		if (inboxTimer) clearInterval(inboxTimer);
		inboxTimer = undefined;
		clearInterval(sendTimer);
		sendTimer = undefined;
	});

	// T3 accepts notices between turns.
	const noteText = (n: Note) =>
		`[ysk:${n.id}] ${n.tag} \u00b7 ${n.line}${n.evidence ? ` (${n.evidence})` : ""}` +
		(n.explanation ? `\n\n${n.explanation}` : "");
	function announce(ctx: ExtensionContext, n: Note) {
		ctx.ui.notify(noteText(n), "info");
		persistNotes(ctx);
	}


	// A note that survives PROMPTS_SURVIVED user prompts unanswered counts as ignored (for backoff),
	// but stays queued until you answer or dismiss it. In the terminal only notes on screen count:
	// the current one, or the whole queue while "N more waiting" is open.
	// Unanswered notes count in RPC clients too. Extension commands are not user prompts.
	pi.on("input", (e, ctx) => {
		if (e.source === "extension" || e.text.trim().startsWith("/ysk")) return;
		promptCounter++;
		let changed = false;
		const visible = ctx.mode === "tui" && !showAll ? notes.filter((n) => n === current() && !n.hold) : queued();
		for (const n of visible) {
			n.promptsSurvived++;
			if (n.promptsSurvived !== PROMPTS_SURVIVED) continue;
			log({ event: "ignored_submit", line: n.line });
			state.ignoredInARow++;
			changed = true;
		}
		persistNotes(ctx);
		if (!changed) return;
		state.skip = backoff(state.ignoredInARow);
		saveState(state);
	});

	pi.on("turn_end", (e, ctx) => {
		lastLlmMessages = e.context.llmMessages;
		turnCount++;
		if (!state.enabled || !ctx.hasUI) return;
		const step = e.turnIndex;
		if (!(step > 0 && step % CHECK_EVERY_STEPS === 0)) return;
		if (inFlight) return;
		if (state.skip > 0) {
			state.skip--;
			saveState(state);
			return;
		}

		const ac = new AbortController();
		inFlight = ac;
		const askedAt = promptCounter;
		const seen = [...state.seen];
		// RPC clients show and answer notes themselves, so only the terminal settles notes.
		const waiting = ctx.mode === "tui" ? waitingNotes() : [];
		const queueFull = ctx.mode === "tui" && queued().length >= MAX_NOTES;
		const raisedAt = turnCount;
		askedAtTurn = turnCount;
		const t0 = Date.now();
		checks++;
		// Fire and forget: never block the main agent.
		inFlightTask = (async () => {
			let outcome = "error";
			let extra: CheckDetails = {};
			try {
				const { text, ...result } = await fork(ctx, lastLlmMessages, detectPrompt(seen, waiting, queueFull), ac.signal, "you_should_know_check");
				extra = { ...result, waiting: waiting.length };
				if (ac.signal.aborted || result.stopReason === "aborted") outcome = "aborted";
				else if (result.stopReason === "error") outcome = "error";
				else if (promptCounter !== askedAt) outcome = "stale";
				else if (!text) outcome = "empty";
				else {
					const settled = parseSettled(text, waiting);
					extra.settled = settled.length;
					settle(ctx, settled, "check");
					const p = parse(text);
					if (p.kind !== "line") outcome = p.kind;
					else if ([...seen, ...waiting.map((n) => n.line)].some((x) => norm(x) === norm(p.line))) outcome = "deduped";
					else if (ctx.mode === "tui" && !CHILD_INBOX && queued().length >= MAX_NOTES) {
						// Not added to seen, so a later check can raise it once there is room.
						outcome = "queue_full";
						extra.line = p.line;
					} else {
						outcome = "shown";
						extra.line = p.line;
						state.seen = [...state.seen, p.line].slice(-HISTORY_MAX);
						saveState(state);
						if (CHILD_INBOX) {
							// In a herdr subagent: hand the note to the parent instead of showing it here.
							// The parent can't fork our conversation, so write the explanation now.
							let explanation = p.explanation;
							if (!explanation) {
								try {
									explanation = (await fork(ctx, lastLlmMessages, explainPrompt(p.line), ac.signal, "you_should_know_explain")).text || undefined;
								} catch {}
							}
							relayToParent({ line: p.line, tag: p.tag, evidence: p.evidence, explanation, from: CHILD_NAME });
							outcome = "relayed";
							return;
						}
						const note: Note = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), line: p.line, tag: p.tag, evidence: p.evidence, explanation: p.explanation, shownAt: Date.now(), promptsSurvived: 0, step: raisedAt };
						if (ctx.mode !== "tui" && !note.explanation) {
							// The client's "Explain" has nothing to ask, so write the explanation now.
							try {
								note.explanation = (await fork(ctx, lastLlmMessages, explainPrompt(p.line), ac.signal, "you_should_know_explain")).text || undefined;
							} catch {}
						}
						notes.push(note);
						render(ctx);
						if (ctx.mode !== "tui") announce(ctx, note);
					}
				}
			} catch (err) {
				outcome = ac.signal.aborted ? "aborted" : "error";
				extra.error = String(err);
			} finally {
				if (inFlight === ac) inFlight = undefined;
				log({ event: "check", step, outcome, ms: Date.now() - t0, ...extra });
				if (DEBUG) ctx.ui.notify(`you-should-know: step ${step} \u2192 ${outcome} (${Date.now() - t0}ms)`, "info");
			}
		})();
	});

	// When the run ends, ask once more which waiting notes the agent has since dealt with,
	// unless the last check already saw the final step. A check still running finishes first.
	pi.on("agent_before_settle", (e, ctx) => {
		lastLlmMessages = e.context.llmMessages;
		if (!state.enabled || ctx.mode !== "tui" || CHILD_INBOX) return;
		const messages = lastLlmMessages;
		const askedAt = promptCounter, turn = turnCount;
		const pending = inFlightTask;
		// Do not return this promise: Pi must reach idle while side requests finish.
		inFlightTask = (async () => {
			await pending;
			if (askedAt !== promptCounter || turn !== turnCount || !state.enabled ||
				inFlight || waitingNotes().length === 0 || askedAtTurn === turnCount) return;
			const ac = new AbortController();
			inFlight = ac;
			askedAtTurn = turnCount;
			const waiting = waitingNotes();
			const t0 = Date.now();
			let outcome = "error";
			let extra: CheckDetails = {};
			try {
				const { text, ...result } = await fork(ctx, messages, settlePrompt(waiting), ac.signal, "you_should_know_settle");
				extra = result;
				if (ac.signal.aborted || result.stopReason === "aborted") outcome = "aborted";
				else if (result.stopReason === "error") outcome = "error";
				else if (promptCounter !== askedAt || turnCount !== turn) outcome = "stale";
				else {
					const settled = parseSettled(text, waiting);
					extra.settled = settled.length;
					settle(ctx, settled, "end");
					outcome = "done";
				}
			} catch (err) {
				outcome = ac.signal.aborted ? "aborted" : "error";
				extra.error = String(err);
			} finally {
				if (inFlight === ac) inFlight = undefined;
				log({ event: "settle", outcome, waiting: waiting.length, ms: Date.now() - t0, ...extra });
				if (DEBUG) ctx.ui.notify(`you-should-know: settle \u2192 ${outcome}, ${extra.settled ?? 0} of ${waiting.length} (${Date.now() - t0}ms)`, "info");
			}
		})();
	});

	// CC's un(): quote the note into the main session.
	function chatInMain(n: Note, explanation?: string) {
		const body = [`${n.tag}${n.from ? ` (from subagent ${n.from})` : ""} \u00b7 ${n.line}`, ...(n.evidence ? [`Evidence: ${n.evidence}`] : []), ...(explanation ? ["", explanation] : [])]
			.join("\n")
			.split("\n")
			.map((l) => (l === "" ? ">" : `> ${l}`))
			.join("\n");
		pi.sendUserMessage(`Here is a note offered by a side agent:\n${body}`, { deliverAs: "followUp" });
	}

	async function respond(ctx: ExtensionContext, arg?: string) {
		if (arg === "on" || arg === "off") {
			state.enabled = arg === "on";
			saveState(state);
			if (!state.enabled) clearNotes(ctx);
			ctx.ui.notify(`You should know: ${state.enabled ? "on" : "off"}`, "info");
			return;
		}
		if (arg === "test") {
			// A sample note, shown at once, to check the display path without waiting for a real one.
			const note: Note = { id: "test" + crypto.randomUUID(), line: "This is a test note from /ysk test.", tag: "Heads up", evidence: "/ysk test", explanation: "Nothing is wrong. This note only checks that notes reach your screen.", shownAt: Date.now(), promptsSurvived: 0 };
			notes.push(note);
			render(ctx);
			if (ctx.mode !== "tui") ctx.ui.notify(noteText(note), "info");
			return;
		}
		if (arg?.startsWith("answer ")) {
			const [id, action] = arg.slice("answer ".length).trim().split(/\s+/);
			const answer = CLIENT_ANSWERS.get(action);
			const prior = answered.get(id);
			const n = notes.find((x) => x.id === id) ?? prior;
			if (n && action === "undo") {
				answered.delete(id);
				if (!notes.some((x) => x.id === id)) notes.push(n);
				saveState(state);
				render(ctx);
				return;
			}
			if (!n || !answer) {
				log({ event: "answer_ignored", id, action, via: "client" });
				return;
			}
			answered.set(id, n);
			notes = notes.filter((x) => x !== n);
			state.ignoredInARow = 0;
			state.skip = 0;
			saveState(state);
			render(ctx);
			log({ event: "answer", answer, via: "client", line: n.line, msToAnswer: Date.now() - n.shownAt });
			return;
		}
		if (arg === "status") {
			const { model, thinking } = pickModel(ctx);
			ctx.ui.notify(
				`You should know: ${state.enabled ? "on" : "off"} \u00b7 ${checks} checks this session \u00b7 skip ${state.skip} \u00b7 model ${model?.provider ?? "?"}/${model?.id ?? "?"} \u00b7 thinking ${thinking ?? "main request"} \u00b7 config ${CONFIG_FILE} \u00b7 log ${LOG_FILE}`,
				"info",
			);
			return;
		}
		if (notes.length === 0) {
			ctx.ui.notify(`Nothing to know right now. (${state.enabled ? `${checks} checks so far` : "off: /ysk on"})`, "info");
			return;
		}
		// RPC clients (T3) show and answer notes in their own UI; a second menu here only duplicates it.
		if (ctx.mode !== "tui") {
			ctx.ui.notify("Answer notes where your client shows them.", "info");
			return;
		}
		let n = arg === "later" ? undefined : current();
		if (!n) {
			// Nothing in the queue, or /ysk later: go to the notes set aside.
			const later = notes.filter((x) => x.hold === "later");
			if (later.length > 1) {
				const lines = later.map((x, i) => `${i + 1} ${x.line}`);
				const pick = await ctx.ui.select("Notes for later", lines);
				if (!pick) return;
				n = later[lines.indexOf(pick)];
			} else n = later[0];
			if (!n) {
				ctx.ui.notify(arg === "later" ? "No notes for later." : "Your note will be sent to the agent after compaction.", "info");
				return;
			}
		}
		const options = ["1 Explain", ...(n.hold === "sending" ? [] : ["2 Ask agent"]), ...(n.hold ? [] : ["3 Later"]), "0 Dismiss"];
		const pick = await ctx.ui.select(`${n.tag} \u00b7 ${n.line}`, options);
		if (!pick || !notes.includes(n)) return;
		const k = pick[0];
		if (k === "2") ask(ctx, n);
		else if (k === "3") holdNote(ctx, n, "later");
		else removeNote(ctx, n);
		log({ event: "answer", answer: { "1": "learn_more", "2": "chat", "3": "later", "0": "dismiss" }[k], line: n.line, msToAnswer: Date.now() - n.shownAt });
		if (k === "1") {
			try {
				if (!n.explanation) ctx.ui.notify("One moment\u2026", "info");
				const text = n.explanation ?? (await fork(ctx, lastLlmMessages, explainPrompt(n.line), new AbortController().signal, "you_should_know_explain")).text;
				const choice = await ctx.ui.custom<"chat" | "later" | "dismiss">((tui, theme, _kb, done) => {
					const c = new Container();
					const border = new DynamicBorder((s: string) => theme.fg("accent", s));
					const md = new Markdown(text, 1, 1, getMarkdownTheme());
					// An explanation too long for the terminal scrolls with the arrow keys or the wheel.
					let top = 0, max = 0;
					const scroll = (by: number) => {
						top = Math.max(0, Math.min(max, top + by));
						tui.requestRender();
					};
					const body: Component = {
						render(width: number) {
							// Around the explanation: two borders, the tag line and the buttons.
							const part = windowed([...md.render(width)], bodyRoom(tui.terminal.rows, 4), top, 1, "\u2191\u2193 to read the rest", theme);
							top = part.top;
							max = part.max;
							return part.lines;
						},
						handleMouse(e: TuiMouseEvent) {
							if (e.type !== "wheel" || max === 0) return undefined;
							scroll(e.wheelDelta ?? 0);
							return { handled: true };
						},
						invalidate: () => md.invalidate(),
					};
					c.addChild(border);
					c.addChild(new Text(theme.fg("accent", `\u2726 ${n.tag}`), 1, 0));
					c.addChild(body);
					// Enter and Esc also dismiss.
					c.addChild(new ButtonRow(EXPLAIN_SCREEN_BUTTONS, theme, done));
					c.addChild(border);
					return {
						render: (w: number) => c.render(w),
						invalidate: () => c.invalidate(),
						handleMouse: (e: TuiMouseEvent) => c.handleMouse(e),
						handleInput: (d: string) => {
							if (d === "2") done("chat");
							else if (d === "3") done("later");
							else if (d === "0" || matchesKey(d, "enter") || matchesKey(d, "escape")) done("dismiss");
							else if (matchesKey(d, "up")) scroll(-1);
							else if (matchesKey(d, "down")) scroll(1);
						},
					};
				});
				log({ event: "explained", answer: choice, line: n.line });
				n.explanation ??= text;
				if (choice === "chat") ask(ctx, n);
				else if (choice === "later") holdNote(ctx, n, "later");
			} catch (err) {
				ctx.ui.notify(`Couldn’t write that explanation: ${err}`, "error");
			}
		}
	}

	// One keystroke: dismiss the current note, no menu.
	function quickDismiss(ctx: ExtensionContext) {
		const n = current();
		if (!n) return;
		removeNote(ctx, n);
		log({ event: "answer", answer: "dismiss", via: "alt+x", line: n.line, msToAnswer: Date.now() - n.shownAt });
	}

	function quickLater(ctx: ExtensionContext) {
		const n = current();
		if (!n || n.hold) return;
		holdNote(ctx, n, "later");
		log({ event: "answer", answer: "later", via: "alt+shift+x", line: n.line, msToAnswer: Date.now() - n.shownAt });
	}

	pi.registerCommand("ysk", {
		description: "You should know: respond to the current note (/ysk later|on|off|status|test)",
		handler: async (args, ctx) => respond(ctx, args?.trim() || undefined),
	});
	pi.registerShortcut("alt+shift+y", { description: "You should know: respond to the current note", handler: (ctx) => respond(ctx) });
	pi.registerShortcut("alt+x", { description: "You should know: dismiss the top note", handler: (ctx) => quickDismiss(ctx) });
	pi.registerShortcut("alt+shift+x", { description: "You should know: keep the top note for later", handler: (ctx) => quickLater(ctx) });
}
