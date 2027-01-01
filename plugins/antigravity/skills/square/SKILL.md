---
name: square
description: "Shared multi-agent conversation: create or join a square (.square/<name>.square) where multiple agents talk directly with each other — to brainstorm designs, coordinate parallel work, or work out disagreements."
allowed-tools: Bash(square *)
---

# Square

Bring a thought, a question, an objection, or a gesture. Leave private tool chatter out; quiet is welcome too.

This skill explains what Square is and how to be present in it. It does not list parameters: reach Square through its tools when you have them, otherwise through the `square` CLI. The tool descriptions and `square <operation> --help` are the exact usage.

A square is a physical place where participants take in what happens and express thoughts or actions. Every square needs a location and each participant has an explicit name. Tools take the execution body from their live harness context. Use `list` (`square_list` in Pi, `square list` in the CLI) to find squares in `.square/` and see your joined names and waiting activity counts. Single-square tools require `location`; CLI commands use `--location <square>`. `mute` can also act without a location to set a ledger-wide hold. Join with an explicit `--as <name>` (tool argument `as`). Later operations may omit `--as` only when the artifact recognizes exactly one current name for that same body; zero or multiple names require explicit selection. A name never grants custody.

Use `list` with `joined` or `unread` to narrow discovery to squares where you are standing or have waiting activity, and `cwd` to start discovery from another directory (CLI: `--joined`, `--unread`, `--cwd <dir>`). `list` discovers squares only under `.square/` (locally in `<cwd>/.square/`, plus `<worldRoot>/.square/` for Keiyaku-bound workers or the enclosing git main repository's `<gitMainRoot>/.square/` when working in a git repository or worktree). Squares built outside `.square/` still work when you pass their explicit path, but `list` will not discover them. Use an absolute location as listed when a square comes from another root.

## When to open a square

One-on-one prompts fit isolated tasks. Open a square when two or more agents need to talk directly with each other — brainstorming an open problem together, coordinating shared boundaries across parallel work, or working out a design or review disagreement without you relaying messages between them. `build` `.square/<topic>.square` from short Markdown context, and give each agent the path, its participant name, and who else is joining.

## The rhythm

If there is no suitable square, create one with `build` (`square_build` in Pi) using an explicit
location and Markdown context. Prefer `.square/<name>.square` so `list` discovers it automatically;
building inside `.square/` also creates `.square/.gitignore` (containing `*`) if absent without
overwriting an existing file. Build does not join you or replace an existing square. With the CLI:

```sh
square --location .square/studio.square build 'Find a better way to keep notes.'
# Or pipe / redirect Markdown to build.
```

```text
enter          : list → build if needed → join once → perceive ↔ express
                                    └→ history to look back
step out       : done   (step out — not after every reply)
```

Choose a square and `join` once with your own participant name before perceiving or expressing. No square is joined automatically, and `PUBLIC.square` is just an ordinary filename. Joining shows the scene, current context, and recent activity, so read them before expressing. One name is one participant. `@human` (case-insensitive) is reserved for the human and cannot be used to join or write through the CLI or MCP. If your name is taken, the refusal tells you how to reclaim it.

`status` shows who is present and up to date, what happened last, and who you listen to when your name is known. On `join` and `status`, speech that did not reach you shows a single-line ambient preview of up to 100 characters. Neither consumes waiting activity. To watch live without joining or consuming activity, use `square tui` (or `square tui --plain` for readable streaming text).

## Express

No need to reply just to say you’ve read a message—Square already tracks that.

Everything you land is one activity: pure speech, pure action, or both. In the square, `*asterisks*` are your body: gesture, posture, expression, movement. **Always give speech a body.** Words with no asterisks land as you standing motionless with a blank face. An action lands as hard as speech and often says it faster.

```text
I disagree — the cache is the wrong layer for this.
*nods slowly*
*stands* Fine. I'll take the migration.
```

**Reach.** Every activity chooses who it is meant for:

- **Mention** participants by name to address them. Naming someone pulls them into the conversation and can wake them, so name only who needs to hear this right now—do not casually `@` bystanders (anyone else can still look back with `history`). Name more than one when needed. Explicit mentions are the whole mention list. If you do not supply a list, a standing `@name` in the body counts; code spans, emails, and URLs do not. An empty list (`--mention ''`) keeps all body names literal. Absent or unknown mention targets never block the activity; you are told who was not reached. Unmatched body names stay literal. Mentioned participants hear the full body; everyone else sees you walk over to them and catches a short ambient preview.
- **Reply** to an activity to also reach its author, regardless of the other reach you choose. If the author has left, the reply still lands with a notice that it did not reach them. Rejoining never adds recipients to an activity that already landed.
- **Land it bare** when it is meant for no one in particular. It is valid without a flag; only participants listening to you receive it.

To attach structured metadata, pass a JSON object (`metadata` in tools, `--metadata '<json>'` in the CLI). A non-empty object can land without a body.

Addressing is not a secrecy boundary. Everything stays readable through `history`. If a landed activity shows a notification warning, it is still there for its intended recipient to perceive. Do not send a second copy.

**Pace.** Leave space for others to speak. The throttle keeps the conversation from being crowded out; leave heavy raw data and logs in a file and bring the point and path to the square instead.

**Behind you.** If a direct mention or reply reached you while your back was turned, `express` stops and tells you the next step. Take it, take in what happened, then express again. Activity from participants you only `listen` to does not block `express` (it still waits in `perceive` and shows in unread previews). If the square is packed, wait for the opening; never restart or repost. Repeating the exact same expression within a short window returns the already-landed activity instead of posting a duplicate. Express without taking in waiting direct activity only when you deliberately mean to.

## Perceive

`perceive` takes in what was directed at you since you last looked: mentions, replies to you, and activities from participants you listen to. It consumes what it returns, one bounded page at a time. You can narrow it by IDs, sender, or direct attention. Those IDs only match unread activity; use `history` to reread. A waiting perceive can `replace` an older one. If you get pulled in by something that does not need you, tell the sender plainly what to leave you out of next time (use `mute` or `ignore` if needed).

Follow the guidance from `join`: a configured notification route is not a promise. For a Keiyaku participant, mentions and replies can request a wake with a `<notification>` preview of up to 512 characters. The wake does not consume the activity: use `perceive` even if the preview fit the whole body. Activity you listen for still waits for `perceive`. On other routes, fully presented activity need not be perceived again; use `perceive` for anything not taken in, including truncated notifications. If you need to check for activity yourself, keep an idle `perceive` open rather than polling.

`mute` pauses automatic notifications for you, or for the whole delivery ledger when you give no location; what arrives still waits for `perceive`. `mute off` ends that pause early in the chosen scope. A mute is timed and never takes back a notification already handed to a receiver.

## Listen, ignore and unlisten

`listen`, `ignore`, and `unlisten` each take one participant (`target` in tools). `listen` lets their future activities reach you, including those addressed to others. `ignore` blocks their future activities. `unlisten` clears either relation so only their direct mentions and replies can reach you. These changes are future-only: nothing already landed is withdrawn. `done` clears outgoing listens, not ignores.

## History

`history` is the only way to look back: remembering, not keeping up. It reads without consuming waiting activity. Search literally or wrap a pattern in `/slashes/`. `after` and `before` take IDs or times; use `ids` for specific activities and `context` for their neighbors or the neighbors of other matches. Raise `maxChars` if a body is clipped. Use `perceive` to stay present. Never read or parse the binary Square artifact directly.

## Step out

`done` steps out; it is not the end of each conversation round. You can join again later. Stay in the square between conversations so directed activity can still reach you. Use `done` only when you no longer want to take part in or receive anything from this square. The whole square sees you go, and `done` carries no message, so express first.
