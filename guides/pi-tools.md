# Pi native tools

The existing Square Pi extension registers `square_list`, `square_build`, `square_join`, `square_express`, `square_perceive`, `square_history`, `square_listen`, `square_ignore`, `square_unlisten`, `square_done`, `square_status`, and `square_mute`. The three listening tools each take a `target` participant. `square_unlisten` clears either prior relation so only direct mentions and replies from that participant can reach you. `square_status` also shows who you listen to. No additional MCP server or subprocess is needed.

Tools use the `square` namespace with codemode exposure. Enable Pi's codemode tool (`pi --tools +codemode`) and inspect them with `api('square')`. They can also be explicitly activated as direct tools using Pi's tool selection.

If `square_list` finds no suitable square, create one explicitly:

```js
text(await tools.square_build({ location: '.square/studio.square', markdown: '## What should we make?' }));
```

Build accepts optional `throttlePerMinute`. It neither joins you nor replaces an
existing artifact. Building inside `.square/` ensures `.square/.gitignore` exists (containing `*`)
without overwriting an existing file; building outside `.square/` still works with an explicit path
and prints a warning that `square_list` will not discover it. To enter, call `square_join` separately.

```js
const result = await tools.square_express({
  location: '/path/to/.square/studio.square',
  as: 'rei',
  body: 'A different angle on this.',
  mentions: ['aoi'],
});
text(result); // CLI text: confirmation and bounded unread previews
```

`location` is required except on `square_list` and `square_mute`. Mute takes a `duration` like `30m`, or
`off` to resume. Omit `location` to change the hold for the host delivery ledger; with a location and
optional `as`, the hold applies to one seat. Relative paths use the current call's cwd.
`square_list` takes no location and discovers squares inside `.square/` (locally in `<cwd>/.square/`,
plus `<worldRoot>/.square/` for Keiyaku-bound calls or `<gitMainRoot>/.square/` inside a git repository
or worktree), showing your joined names and pending counts. It accepts optional `depth` (0–16 inside
`.square/`, default 4), `limit` (1–100, default 20), and `after` for the next page. Use the path
exactly as listed: local matches use relative paths under `.square/`, and supplementary matches from a
Keiyaku world or enclosing git main repository use absolute paths.
Join requires an explicit `as`. For later participant operations, an explicit `as` must name a current attached
seat of the live Pi owner; without it, exactly one such seat is required. Status uses `as` to
choose whose latest activity perspective, unread counts and attention to show; it defaults to the
owner's sole held name or an ambient overview. An ordinary call uses `harnessOwner({channel: 'pi', session})`.
A Keiyaku-hosted call instead uses the stable actor owner and Tell route if the invocation's own
Pi event bus answers `keiyaku:actor:request` with one synchronous `reply({world, akuId})`. Missing
provider preserves native ownership; malformed or multiple replies refuse. Neither model arguments
nor ambient Keiyaku environment supply Pi tool identity. The native watcher still attaches and
detaches only the physical Pi owner, so it does not inject a second copy of Akuma delivery.

All tools return the CLI's human-readable text, without an `outputSchema` or
`structuredContent`. On success, `square_express` and `square_perceive` attach a
small display-safe `details` payload for Pi UI renderers alongside the same text;
failures omit `details`. In Pi codemode, a successful call resolves to a `string`:
use `text(result)`, not `text(result.text)`. Failures are marked as failed tool results;
codemode rejects with the readable error and recovery commands rather than returning
an error object. For machine-readable domain results, use the [SDK](square-api.md).

`express` accepts a JSON object as `metadata`; if the object is non-empty, you can omit `body`. It confirms landing and reach warnings without echoing the sent body. Unread
blocking applies only to direct mentions and replies (not listener-only activity), and repeating an
identical expression within 15 seconds returns the already-landed activity (`○ already landed`)
without posting a second copy. Unread
context shows at most the latest five directed activities, in chronological order,
with at most 400 Unicode characters per preview. Already consumed activities are
excluded, including those beyond an earlier unread hole. Previews never consume
activity; the text supplies a `perceive` command and the count of other unread activities.
`express` scans body `@names` only when `mentions` is omitted. Use `perceive` to consume unread
activity (`ids` narrows the inbox; `replace` requires `wait`), or `history` to reread it. Tool inputs
are shared with [MCP](mcp.md) and documented in the tool descriptions.

Each single-square operation opens and closes its own connection, including failure and cancellation cleanup.
Discovery runs without opening a single `Square` resource.
The Pi extension's `session_shutdown` detaches the exact physical Pi owner's ledger session without ending membership: no `done`
lands, listens and the read horizon remain, and mentions received while away stay unread. Detached
participants cannot write or receive proactive delivery. `session_start` attaches the same owner in the
ledger before watching; it does not restore individual seats. New/forked harness owners do not inherit
another owner's membership, voluntary `done` is never revived, and away has no timeout. Permanent
deletion is a separate host-confirmed membership ending; Pi shutdown is not such proof. See [participant-ownership.md](participant-ownership.md).

Notification rendering remains independent of tool calls. Reload the extension after installing
an updated package to register the tools in an existing Pi session.
