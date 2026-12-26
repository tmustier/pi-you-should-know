# pi-you-should-know

A Pi extension that occasionally taps you on the shoulder: "heads up, you probably missed this."

While an agent works, a second copy of the conversation is asked one question every few steps: is there something the user should know but probably didn't notice? Usually the answer is no and you see nothing. When the answer is yes, a short note appears above the editor, with a pointer to where it came from (a file and line, a test, a command).

It's a port of the "you should know" plugin built into Claude Code.

## Using it

- A note shows up above the editor, like `✦ Heads up · The agent loosened the test threshold from 0.8 to 0.65.` One note shows at a time. When there are others, a count appears under it, like `2 more waiting · 1 for later`; click that in fullscreen mode to see them all.
- `/ysk` or alt+shift+y: open the top note. Choose `1 Explain`, `2 Ask agent`, `3 Later` or `0 Dismiss`.
- alt+x: dismiss the top note.
- alt+shift+x: keep the top note for later. The next one takes its place, and the note stays with the session until you answer it or the agent deals with it. Notes kept for later don't count towards the 5 that can wait. `/ysk later` opens them; so does `/ysk` when nothing else is waiting.
- In fullscreen mode, each note ends with `[Ask agent]  [Later]  [×]`: one click sends it to the agent, keeps it for later or dismisses it. Dismissing shows Undo for 5 seconds. Click the note's text to open it under its line: it shows the explanation, then the evidence (a link, when the evidence is a file), then the same answers. Ask agent sends the agent the note, its evidence and that same explanation. If Pi is compacting, the note is kept and sent when that finishes. When the explanation is too long for the terminal, scroll it with the mouse wheel; the buttons stay on screen. You can keep typing while a note is open. The open note is the one `/ysk` and alt+x act on. Dragging across a note still selects its text.
- The explanation screen opened from `/ysk` shows Ask agent, Later and Dismiss as buttons, which you can click or press the key shown. Enter and Esc dismiss. The up and down arrows scroll an explanation that is too long for the terminal.
- `/ysk off`, `/ysk on`, `/ysk status`: turn it off and on, or see how many checks it has run.

Notes leave on their own when the agent deals with them. Each later check, and one more when the agent finishes, is asked which waiting notes the agent has since fixed, investigated or told you about; those disappear (the note you have open stays). The checks also skip anything the agent has only just come across, since it usually handles that itself. Up to 5 notes wait at once; while 5 are waiting, new notes are held back until there is room.

If you keep ignoring notes, it checks less often. Answering any note resets that.

Open notes and answer history are saved with the Pi session. The last 50 notes shown are saved under `~/.pi/agent/you-should-know/` (or your `PI_CODING_AGENT_DIR`), shared by every project, and later checks skip them. Relayed child notes stay in the inbox until they appear in the parent’s saved conversation.

## In RPC clients

Without Pi's terminal UI (for example in T3 Code), each note is sent once as a notification in the form `[ysk:<id>] <tag> · <line> (<evidence>)`, followed by its explanation, so the client can show and answer it. The client reports each answer back with `/ysk answer <id> <action>` (`knew`, `dismiss`, `learn` or `send`); that removes the note silently. `knew` is treated as `dismiss`. Notes are sent immediately, including between runs. T3 Code shows them in its heads-up band; `/ysk` points to those controls. Notes and answers survive a Pi restart. The client can undo an answer with `/ysk answer <id> undo`. Unanswered notes reduce the check frequency in RPC clients too.

## With herdr subagents

When the extension runs inside a [pi-herdr-subagents](https://github.com/aliceisjustplaying/pi-herdr-subagents) subagent, its notes aren't shown in the subagent's pane. They're passed to the parent agent as a message instead, labeled with the subagent's name, so the agent that's coordinating the work can act on them.

## Side models

By default each check uses the main model at the main thinking level. The check then starts with the same request bytes as the main agent and reads the main conversation from the prompt cache. Another model, or the same model at another thinking level, misses that cache and pays for the whole conversation again: on GPT-6.1 Sol a check read 72% to 83% of its input from cache at the main level and 0% at another level, about four times the cost.

You can still route a model family to another model or thinking level in `~/.pi/agent/you-should-know/config.json` (under `PI_CODING_AGENT_DIR` when set):

```json
{
  "gpt": { "model": "openai-codex/gpt-6.1-sol", "thinking": "high" },
  "fable": { "model": "anthropic/claude-opus-5-5", "thinking": "medium" }
}
```

`gpt` covers GPT models and `fable` covers Claude Fable models (including versioned variants). Each model value is a registered `provider/model-id`, using that provider's credentials; a missing model means the main model. Thinking accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`, subject to the selected model's support. A route to the main model at the main thinking level is treated as the cached default. Changes apply to the next check or explanation; `/ysk status` shows the effective model, thinking and config path.

The existing `YSK_MODEL` environment variable overrides the model for any family. Unknown model IDs fail the check rather than silently using the main model.

## Cost

A same-model check copies the main request (tools, system prompt, thinking) and adds only the new turn and the question, so most of its input is read from cache. This also works when another extension puts a message in front of the main request, as the Anthropic OAuth fix does. Pi does not run other extensions' request hooks on a check's own request, so an extension that rewrites requests (such as the OAuth fix) must load before this one. Every check is logged, with token usage, to `~/.pi/agent/you-should-know/checks.jsonl`.

Each check, settle pass and explanation is also recorded in the current Pi session: its token usage (kind `you_should_know_check`, `you_should_know_settle` or `you_should_know_explain`), so session totals and the footer count it, followed by a `side-call` entry with the provider, model, the id of the latest message when it started, latency, stop reason and the model's text. Nothing is sent to the conversation, and a side request that finishes after a session change is not recorded. A same-model check copies the main agent's latest request (tools, system prompt, earlier messages and their cache markers) and adds its own messages after it unmarked, so it reads the main conversation's prompt cache and writes nothing of its own. It does this only when that request went to the same provider and API as the check. On Anthropic the check also leaves the main conversation's message thread alone. On Responses-style APIs such as OpenAI Codex, the check keeps the items the provider put in front of the main request (Codex declares the tools there) and tells the model not to call tools. The check's own copy of the conversation and the main request are joined at the latest message both hold, so a message that differs earlier on (a subagent's completion notice added to a tool result, for example) does not cost the cache after it. On Claude Code this needs a provider that shows Pi its request, as the [pi-claude-code fork](https://github.com/tmustier/pi-claude-code) does; with upstream pi-claude-code the check cannot see the main request and does not read its cache. A check on Claude Code carries no session ID, so it runs on its own short-lived Claude Code process and leaves the working agent's alone.

With `YSK_DEBUG=1`, each check reports its outcome. When it retains the entire main request prefix, it also compares its cache read with the main request's cache read plus write. A shortfall shows a warning and logs `cache: { read, expected, ok: false }`. Partial matches still reuse the matching prefix, but skip this comparison: they cannot be expected to read the entire main cache. Diagnostics belong to each request, even when an explanation runs concurrently.

## Install

    pi install git:github.com/aliceisjustplaying/pi-you-should-know
