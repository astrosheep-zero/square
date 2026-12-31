# Paired native Keiyaku wake witness

`npm test` includes `test/keiyaku-delivery.test.js`. It runs the built Square with the locked
**published** `@astrosheep/keiyaku@4.6.41` and Pi 1.5.2, including real detached Bodies and the
Square Pi extension. No SDK override, manual Tell, provider replacement, user model or credentials.
Only the loopback model responses are fixtures. Keiyaku supplies Pi's codemode extension itself.

## Reproduce the packaged pair (Unix)

Use a clean candidate checkout, Node >=22.19 and the OpenCode 2.0.20 executable. Start with
`env -i` and an explicit PATH containing Node, npm, Git and OpenCode. Do not inherit a working
World, session identity, launcher overrides, global config or ledger. Use a fresh scratch for
each candidate; retain both tarball hashes, the candidate SHA, package tree and versions.

```sh
set -eu
scratch=$(mktemp -d)
scratch=$(cd "$scratch" && pwd -P)
export HOME="$scratch"
git rev-parse HEAD
node --version
opencode --version
npm ci
npm run build
npm pack --ignore-scripts --pack-destination "$scratch"
npm pack @astrosheep/keiyaku@4.6.41 --ignore-scripts --pack-destination "$scratch"
shasum -a 256 "$scratch"/*.tgz
mkdir -p "$scratch/pair/test/fixtures" "$scratch/pair/test/support" "$scratch/run"
cp test/fixtures/keiyaku-witness-model.mjs "$scratch/pair/test/fixtures/"
cp test/support/keiyaku-wake*.mjs "$scratch/pair/test/support/"
cd "$scratch/pair"
npm install --ignore-scripts --no-audit --no-fund --save-exact "$scratch"/*.tgz \
  @earendil-works/pi-coding-agent@1.5.2 @getpaseo/plugin@0.22.4 @getpaseo/client@0.22.4
npm ls @astrosheep/square @astrosheep/keiyaku @astrosheep/keiyaku-plugin-square @earendil-works/pi-coding-agent
node --input-type=module -e "for (const p of ['@astrosheep/square','@astrosheep/keiyaku','@astrosheep/keiyaku-plugin-square','@earendil-works/pi-coding-agent']) console.log(import.meta.resolve(p))"
cd "$scratch/run"
env -i PATH="$PATH" HOME="$PWD" PI_CODING_AGENT_DIR="$PWD/pi" KEIYAKU_HOME="$PWD/.keiyaku" \
  XDG_CONFIG_HOME="$PWD/config" XDG_DATA_HOME="$PWD/data" XDG_CACHE_HOME="$PWD/cache" XDG_STATE_HOME="$PWD/state" \
  SQUARE_DELIVERY="$PWD/delivery.sqlite" OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_AUTOUPDATE=1 \
  node ../pair/test/support/keiyaku-wake.mjs "$(command -v opencode)"
```

The public Keiyaku package and its Square observer 0.1.24 depend on an older Square. Keep those
transitive copies intact. The top-level Square supplies the SDK, CLI, Pi extension and private MCP
server under test. No `SQUARE_KEIYAKU_SDK` is set for the successes. Only the missing-package control
uses an absolute override, pointing to an absent file in scratch.

## Evidence

`keiyaku-wake.mjs` creates its own Git World, square, archetypes and ledger. The extra OpenCode
argument enables `keiyaku-wake-pair.mjs`: a private `serve` with native `mcp.servers.square`,
`codemode: false`, and an exec-only PID observer. The launcher alone supplies actor identity.
OpenCode may request model output before stdio initialization finishes. The fixture requests
catalog discovery until the real tool appears; it never substitutes shell calls for `square_join`
or `square_perceive`. Pi calls those tools via codemode. The Square outcome observer stays enabled.

* `baseline.json` records the native joins after physical exit. Each spawn includes the birth process
  and a Body for the initial join Tell. `pids` records Body IDs plus MCP and server PIDs. Each
  snapshot requires `asleep`, actual process disappearance and a one-second quiet window.
* `sender.ndjson` records the packaged CLI arguments, nonce and landed IDs. Each subsequent
  `*-seat-N.json` contains public Keiyaku timeline rows, session routes and join generations for
  every owner. Compare with `model.ndjson`: one new admitted Tell with coordinates, sender, an
  escaped body preview (up to 512 characters), and guidance to use `perceive` or reread via
  `history`. A new Body sequence and PID (and a new stdio connection for OpenCode) precede native
  perception of the exact nonce on the same seat. Tell is accepted custody, not presentation:
  no receipt from Tell, outcome echo, unrelated wake or extra pending item. No takeover or repeat join.
* The two mentions are followed by a reply alone and a reply naming the same author. Each wakes
  once. Self-address, listening alone and an absent SDK do not start a Tell. The original activity
  remains perceptible without the SDK. A failed assertion or missing physical evidence is not a pass.
