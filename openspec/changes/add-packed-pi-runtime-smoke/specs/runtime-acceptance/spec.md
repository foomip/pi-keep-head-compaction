# Runtime Acceptance Specification

## Purpose

Defines the future acceptance checks that prove a packed
`pi-keep-head-compaction` candidate works when discovered and loaded by a
real Pi host. These requirements specify a harness to be built later; they
do not assert that any runtime check has already run.

## ADDED Requirements

### Requirement: Candidate pack identity

The acceptance harness SHALL pack the candidate with `npm pack` into a
temporary directory outside the shipped `files` list, leaving the source
tree unmodified. It SHALL record package version, git HEAD, Node, npm and
Pi versions, tarball filename, size and SHA-256, and inspect the packaged
file list and `package.json` for the expected entry point, `pi.extensions`
mapping and absence of bundled host dependencies or harness files. The
SHA-256 SHALL identify the bytes under test.

#### Scenario: Pack inspection before host launch

- **WHEN** the harness packs a candidate and inspects the artifact
- **THEN** the evidence names `extensions/keep-head-compaction.ts`,
  `README.md`, `LICENSE` and `package.json`, keeps
  `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` out of
  `dependencies`, and records the tarball SHA-256

#### Scenario: Candidate changes after packing

- **WHEN** the candidate tree differs from the recorded HEAD or tarball bytes
- **THEN** the prior identity is invalidated and the full acceptance sequence
  is rerun against a fresh pack

### Requirement: Isolated real host loading packed bytes

The harness SHALL launch an isolated real Pi host that discovers and loads
the exact packed tarball identified by SHA-256, never a source import or a
path to `extensions/keep-head-compaction.ts`. The host SHALL use a
temporary clean `HOME`, profile, session store and project config, with
`PI_HOLOMEM_RECALL=0`, no live user profile, shared memory, real
credentials, internet model, paid endpoint or personal data.

#### Scenario: Extension discovered from the tarball

- **WHEN** the isolated Pi session starts with only the candidate tarball
  configured as an extension
- **THEN** real host output confirms the packed extension loaded and the
  recorded SHA-256 identifies the bytes loaded

#### Scenario: Host cannot load the tarball

- **WHEN** the host fails to discover or load the packed extension
- **THEN** the run records the exact host version and failure as
  RUNTIME-UNVERIFIED and counts no runtime acceptance scenario as passing

### Requirement: Deterministic local provider

The harness SHALL run a loopback deterministic local test provider with a
synthetic key and marked synthetic entries so the real adapter's model and
auth resolution runs through the host without network access or real
secrets. The provider SHALL record request metadata and the ordered marked
input entries of each summarization request, and SHALL be configurable only
at the model endpoint level, never by replacing the extension's
`session_before_compact` hook or Pi's compaction machinery.

#### Scenario: Real adapter reaches the provider

- **WHEN** compaction delegates summarization through the host
- **THEN** the provider log shows the selected model and synthetic
  credential resolved by the host's model registry, the ordered input
  markers match the expected middle span, and the host's own compaction
  path produced the marked summary

### Requirement: Head, middle and tail preservation

Using synthetic marked entries of known size, the acceptance run SHALL
prove the beginning is retained verbatim inside
`<verbatim-conversation-start>`, the middle is summarized once logically,
and the tail is retained verbatim in original order, with no dropped or
duplicated entries. Logical once-only coverage SHALL be checked against
the ordered input markers of summarization requests and the emitted history,
distinct from raw provider request counts, which retries may increase.

#### Scenario: First head-keeping compaction in real Pi

- **WHEN** a packed extension compacts a synthetic session with distinct
  head, middle and tail spans
- **THEN** the provider's ordered input markers cover the expected middle
  span and no head or tail marker, and the emitted history retains the head
  verbatim, contains the marked middle summary once, keeps every tail
  entry verbatim and in order, and drops or duplicates no marked entry

#### Scenario: Confirmation of marker and notification

- **WHEN** the real host confirms the compaction
- **THEN** the compaction entry's `details` carries
  `kind: "pi-keep-head-compaction"` and `version: 2` with `headText`,
  `priorMiddleSummary`, `readFiles` and `modifiedFiles`, and the host
  notification reports the resolved role and budgets

### Requirement: Tail re-cut in both directions

The acceptance run SHALL compare the returned `firstKeptEntryId` against
the native `firstKeptEntryId` from an equivalent native-only baseline for
both a `tailTokens` smaller than and larger than the host's effective
`compaction.keepRecentTokens`, and SHALL assert the kept tail matches the
re-cut boundary. Under a split-turn preparation, where supported by the
host, the native preparation SHALL be preserved.

#### Scenario: Smaller tail than the native setting

- **WHEN** `tailTokens` is below the session's effective
  `keepRecentTokens`
- **THEN** the returned `firstKeptEntryId` keeps fewer trailing entries than
  the native baseline and the retained tail starts at the re-cut boundary

#### Scenario: Larger tail than the native setting

- **WHEN** `tailTokens` is above the session's effective `keepRecentTokens`
- **THEN** the returned `firstKeptEntryId` keeps more trailing entries than
  the native baseline and no trailing marked entry is dropped

### Requirement: Repeated compaction preserves history

After a second compaction in the same isolated session with new synthetic
middle entries, the acceptance run SHALL assert the carried head is
byte-identical to the first compaction's `headText`, the summarizer input
carries the stored middle summary with no `<verbatim-conversation-start>`
block or head markers, cumulative `readFiles` and `modifiedFiles` cover
every summarized span, and no marked entry is duplicated or lost.

#### Scenario: Second compaction reuses the carried head

- **WHEN** the packed extension compacts a session it already compacted
  after adding new middle entries
- **THEN** `<verbatim-conversation-start>` is unchanged, the summarizer
  input contains the prior middle summary and excludes the wrapped head,
  file lists are cumulative, and the marked-entry ledger has no duplicates
  or losses

### Requirement: Status command on the real host

The packed extension SHALL register `/keep-head-status` on the real host and
SHALL report detected role, configuration sources, configured and scaled
budgets, head status, cumulative file counts, summarizer model and last
outcome without mutating session state.

#### Scenario: Status reports a stand-down and a child role

- **WHEN** `/keep-head-status` runs after a stand-down and in an isolated
  `PI_SUBAGENT_CHILD=1` process
- **THEN** the output names the stand-down reason, the budgets in effect,
  and the `subagent` role with its resolved budgets, and the session
  entries are unchanged

### Requirement: Negative fallback and event distinction

For injected host credential-resolution failure, endpoint authentication
rejection, retry-exhausting provider error, unusable summary and host
compaction failure, the packed extension SHALL stand down safely without
corrupting history or emitting a false success notice. Host credential
failure SHALL be configured at the isolated host's credential layer,
distinct from endpoint HTTP rejection, with stand-down evidenced from real
host output without intercepting `session_before_compact`.

#### Scenario: Credential resolution and endpoint rejection stand down

- **WHEN** isolated host credentials fail to resolve or the deterministic
  provider rejects synthetic auth or fails every attempt
- **THEN** real host notifications, status output or session entries
  demonstrate safe stand-down without intercepting the hook, no
  head-keeping compaction marker is written, no false success is notified,
  and the evidence distinguishes host credential-resolution failure,
  endpoint authentication rejection and retry-exhausting provider error

### Requirement: Native fallback and failure distinction

The evidence SHALL distinguish a stand-down followed by a successful
`session_compact` default compaction from a `session_compact_failed`
outcome where the host supports the event, and SHALL demonstrate both paths
separately where supported. An unsupported event SHALL be reported as
unverified on that host rather than counted as passing.

#### Scenario: Native fallback succeeds after stand-down

- **WHEN** the extension stands down and Pi's default compaction succeeds on
  a supported host
- **THEN** `session_compact` is recorded with a native compaction entry and
  no extension marker, distinct from a final host failure

#### Scenario: Failed host compaction is not a success

- **WHEN** the host emits `session_compact_failed` on a supported host
- **THEN** the evidence records the failure reason distinctly from a
  successful `session_compact` fallback, with no corrupted summary

### Requirement: Evidence, coverage accounting and cleanup

The acceptance run SHALL record host and package versions, artifact
identity, synthetic inputs, real notifications and status output, provider
request logs with ordered input markers, compaction entries, assertion
results and a real-versus-simulated coverage breakdown. It SHALL emit that
sanitized record to a caller path or stdout before deleting the temporary
evidence root, on pass, fail or blocker. If a real host or required
capability cannot run, the result is RUNTIME-UNVERIFIED.

#### Scenario: Unavailable host capability

- **WHEN** the target host lacks `session_compact_failed` or cannot load a
  packed tarball
- **THEN** the run reports RUNTIME-UNVERIFIED with the capability gap
  named and no unverified scenario is counted as passing

#### Scenario: Evidence survives teardown

- **WHEN** the acceptance run finishes by pass, fail or blocker with a
  caller-controlled output path or stdout
- **THEN** the sanitized structured evidence is emitted before the temporary
  evidence root is deleted

### Requirement: Deterministic cleanup

Cleanup SHALL remove temporary profiles, sessions, provider processes,
pack output and evidence roots on both pass and fail without touching a
live user profile, shared memory, credentials or environment exports.

#### Scenario: Deterministic teardown

- **WHEN** the acceptance run ends by pass, fail or blocker
- **THEN** all temporary run directories and the loopback provider are
  removed and no live user profile, credential or shared memory file is
  modified
