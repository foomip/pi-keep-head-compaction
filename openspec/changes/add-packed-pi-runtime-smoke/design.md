# Design

## Context

`extensions/keep-head-compaction.ts` is loaded by Pi as an extension
module. The current suite (`npm test`, `node --test test/*.test.ts`) exercises
pure helpers and drives the `session_before_compact` handler through a stub
`ExtensionAPI` with `setDelegationDepsFactoryForTests`, replacing the real
`compact()` delegation with a fake. That cannot detect a broken `files`
entry in a published tarball, a host whose `compact()` or
`session_compact_failed` event differs, a failure in
`ctx.modelRegistry.getApiKeyAndHeaders`, or a `/keep-head-status` command
that never registers.

This design specifies a future acceptance harness. It changes no shipped
code and runs nothing during this proposal. All tasks in `tasks.md` remain
unchecked until implementation.

## Host-version prerequisites (unresolved assumptions)

The following are prerequisites to verify when the harness is implemented,
not established compatibility claims of the candidate:

- Which Pi CLI/npm/Node versions the harness targets, including whether the
  host is one of the CI compat versions (1.9.1, 1.10.0) or 1.11.x
  matching `devDependencies` in `package.json`. `engines.node` is
  `>=22.19.0`; CI covers Node 22.19 and 26.
- Whether that host supports tarball-based extension discovery of a packed
  `pi-keep-head-compaction` package (via `pi install` / `pi -e` or a
  temporary extension config pointing at the exact tarball).
- Whether `session_compact_failed`, `pi.getSettings()`,
  `modelRegistry.getApiKeyAndHeaders(model)` (including its `ok` verdict),
  `compact()` arity/retry settings, and `/keep-head-status` registration
  exist on that host.
- Whether the host can be pointed at a deterministic local provider through
  its own model/auth configuration without network access or real secrets.

Each prerequisite is recorded with the observed host version in the evidence
record. An unsupported host capability is reported explicitly and is never
counted as passing coverage.

## Artifact identity and pack step

Before any host launch, the harness produces a candidate pack from the
checked-out candidate tree:

1. Record `package.json` version, `git rev-parse HEAD`, Node and npm
   versions, and the Pi CLI version.
2. Produce the tarball with `npm pack` in a temporary output directory that is
   not part of the shipped `files` list; the pack must not modify the source
   tree (`package-lock.json`, `package.json`, `extensions/`).
3. Compute SHA-256 of the tarball and record its filename and byte size.
4. Inspect the tarball file list and the packaged `package.json`: expect
   `extensions/keep-head-compaction.ts`, `README.md`, `LICENSE`,
   `package.json`, `"type": "module"`, `"main": "./extensions/keep-head-compaction.ts"`,
   `"pi".extensions` naming that same entry point, no `dependencies`
   bundling `@earendil-works/pi-coding-agent` or `@earendil-works/pi-ai`,
   and no harness files.
5. Treat that SHA-256 as the identity of everything tested. If the tree
   changes, repack and rerun the whole acceptance sequence.

No push, tag, publish or workflow trigger is part of this step.

## Isolation boundary

The harness runs the real Pi host in a disposable environment:

- A temporary `HOME` and project working directory created per run, with
  a clean Pi profile/session store and a clean
  `<cwd>/.pi/keep-head-compaction.json`; no live user profile, no shared
  memory files, no real credentials, no personal data.
- `PI_HOLOMEM_RECALL=0` in the host environment. No inherited ambient
  extension or ambient provider credential is allowed to satisfy the run.
- The only extension loaded for the acceptance session is the exact packed
  tarball identified by SHA-256. Importing
  `extensions/keep-head-compaction.ts` by path or calling extension
  helpers directly does not satisfy any acceptance scenario.
- The host's model/auth setup points only at a loopback deterministic local
  test provider bound to the temporary run, with a synthetic key and marked
  synthetic entries. No internet model, paid endpoint, real provider key
  or external write.
- The harness observes real host output (notifications, status command
  output, session/compaction entries) without replacing or intercepting the
  `session_before_compact` hook or the delegated `compact()` call.

## Deterministic local test provider

A small loopback HTTP test server owned by the harness supplies a
deterministic OpenAI-compatible completion response for the host's
summarization call. It records request metadata (model, auth header,
prompt shape, attempt count) and the ordered marked middle entries present
in each summarization request, returning a deterministic summary tagged
with a per-run marker so the harness can prove:

- The real adapter reached the provider through the host's own credential
  resolution (`ctx.modelRegistry.getApiKeyAndHeaders`), with the synthetic
  key and selected model.
- The ordered input markers of the summarization request match the expected
  middle span exactly, and the marked summary appears once in the emitted
  history. Retries may repeat provider requests; logical once-only
  coverage of middle entries is checked against the ordered input markers
  and the emitted history, never against raw provider request counts.
- Provider failures and endpoint authentication rejection can be injected
  by altering the server response, without editing the extension or the host.
  An endpoint response cannot inject a host credential-resolution
  `ok: false` verdict; that is configured at the isolated host's
  credential layer instead.

The provider is a test double for the model endpoint, never a replacement
for the Pi extension hook or for Pi's compaction machinery.

## Real-host execution sequence

All scenario inputs use synthetic marked entries of known token size inserted
into the temporary session before compaction fires. Each entry carries a
unique marker so verbatim retention, ordering, duplication and loss are
machine-checkable from the resulting history.

1. **Discovery and status.** Launch the isolated Pi host with the packed
   tarball. Confirm via real host output that the extension loaded from the
   packed bytes (for example `/keep-head-status` reporting role, config
   sources, configured and scaled budgets, summarizer model and
   `last outcome: no compaction decision taken yet`). Confirm the status
   command does not mutate session state.
2. **First head-keeping compaction.** Trigger compaction with a synthetic
   head, a distinct middle and a distinct tail. Assert the provider's ordered
   input markers cover the expected middle span and no head or tail marker,
   and the emitted history contains `<verbatim-conversation-start>` with the
   beginning retained verbatim, the marked middle summary once (logical
   coverage, not a raw request-count assertion), and the tail verbatim in
   original order, with no dropped or duplicated marked entries. Assert the
   compaction entry's `details` has `kind: "pi-keep-head-compaction"` and
   `version: 2`, with `headText`, `priorMiddleSummary`, `readFiles` and
   `modifiedFiles`, and that the confirmation notification reports the
   resolved role and budgets.
3. **Tail re-cut in both directions.** Run separate isolated sessions with
   `tailTokens` smaller than and larger than the host's effective
   `compaction.keepRecentTokens`. Record the native `firstKeptEntryId`
   from a baseline native-only session with the same entries, then assert
   the returned `firstKeptEntryId` moves in the expected direction and the
   kept tail matches the re-cut boundary rather than only a token count.
   Cover the split-turn preparation case where present on the host.
4. **Repeated compaction.** Compact the same session a second time after
   adding new synthetic middle entries. Assert the carried head is
   byte-identical to the first compaction's `headText`, the summarizer input
   carries the prior middle summary and contains no
   `<verbatim-conversation-start>` block or head markers, the cumulative
   `readFiles`/`modifiedFiles` lists include files from both spans,
   and no marked entry is duplicated or lost.
5. **Negative cases.** In independent isolated sessions, inject each of:
   host credential-resolution failure (isolated host credential config
   yielding `ok: false` or no usable key, where supported), endpoint
   authentication rejection (provider HTTP 401), provider error exhausting
   retries, empty or unusable summary, and host compaction failure. Assert
   observable stand-down from real host notifications/session entries
   (no our-marker compaction written, no false success notice, no
   corrupted summary) without intercepting `session_before_compact`.
   Demonstrate separately, where supported, a stand-down followed by a
   successful native fallback (`session_compact` with no our marker) and
   a final host failure (`session_compact_failed`); an unsupported event
   must be reported as unverified on that host. When retry settings are
   observable, include a transient first failure followed by a successful
   retry.
6. **Config and role checks.** Where supported by the isolated host,
   confirm project config precedence and `PI_KEEP_HEAD_TOKENS` override,
   and `/keep-head-status` reporting after a stand-down and in a
   `PI_SUBAGENT_CHILD=1` process, without touching any live profile.

## Evidence and coverage accounting

The harness writes a sanitized structured evidence record outside the packed
tarball with: host Pi/npm/Node versions, package version and git HEAD,
tarball filename and SHA-256, the synthetic entry manifest, the exact config
and environment values used, captured real host notifications and status
output, the provider's request log including ordered input markers, the
resulting session/compaction entries, assertions with pass/fail results,
and a real-vs-simulated coverage table (real host / injected provider /
simulated or unavailable). It emits that record to a caller-controlled
output path or stdout before deleting the temporary evidence root, on pass,
fail or blocker, so deterministic cleanup never destroys the record.

A scenario passes only when its assertion is satisfied against output from
the real host loading the exact packed bytes. A stand-down is not a pass for
head retention; it is a pass only for the negative fallback criterion, and
must be distinguished from a successful native compaction. If a real host
cannot be run, or a required host capability is absent, the result is
RUNTIME-UNVERIFIED with the specific blocker recorded; it must never be
reported as passing or as proof of runtime compatibility.

## Deterministic cleanup

Every run uses a fresh temporary root for `HOME`, project cwd, provider
log, pack output and evidence. Cleanup removes that root on both pass and
fail via a trap/finally handler, stops the loopback provider, and leaves no
profile edits, session files, credentials, environment exports or pack
artifacts behind. No cleanup touches a live user profile or shared memory.
