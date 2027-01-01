# Proposal

## Why

Unit tests and the stub `ExtensionAPI` in `test/hook-fallback.test.ts` prove the
pure helpers and an injected delegation seam, but they do not prove that a
packed `pi-keep-head-compaction` tarball is discovered and executed by a real
Pi host. `README.md` explicitly records that `session_before_compact` wiring
is exercised by hand because it needs a live extension host. Until a
reproducible acceptance check loads the exact packed bytes in an isolated
real Pi session, packaging errors, host API mismatches and credential
resolution failures can reach a release unnoticed.

This change specifies that future acceptance check only. No runtime check has
been executed while producing this proposal; its result is RUNTIME-UNVERIFIED.

## What Changes

- Add a `runtime-acceptance` capability specifying a reproducible acceptance
  harness for a candidate pack of `pi-keep-head-compaction`.
- Require a deterministic pack step and artifact identity record (version,
  tarball name, SHA-256, file list, packed `package.json` fields) before
  any host launch.
- Require an isolated real Pi host to discover and load those exact packed
  bytes, never a source import or an injected hook replacement, using a
  temporary clean profile and session with synthetic marked entries and a
  deterministic local test provider.
- Define positive and negative acceptance criteria for head/middle/tail
  preservation, tail override in both directions, repeated compaction,
  status reporting, native fallback on failure, evidence, cleanup and an
  explicit RUNTIME-UNVERIFIED outcome when a real host cannot run.

No shipped code, packaging, tests, fixtures or CI behavior changes here.

## Capabilities

### New Capabilities

- `runtime-acceptance`: acceptance requirements and scenarios for packing
  the candidate and exercising the packed extension inside an isolated real
  Pi host, including evidence and cleanup.

### Modified Capabilities

None.

## Impact

- New files only, under
  `openspec/changes/add-packed-pi-runtime-smoke/`: `.openspec.yaml`,
  `proposal.md`, `design.md`, `tasks.md` and
  `specs/runtime-acceptance/spec.md`.
- Existing `openspec/specs/compaction/spec.md` and the in-flight
  `pi-better-compact-parity` change are not touched.
- Future implementation will add a harness outside the shipped `files`
  list (so it never enters the tarball), without changing the compaction
  pipeline, dependency versions or release workflow.
- Live `main` is two commits newer (package metadata and CI only); the
  future implementation task rechecks those diffs before applying this spec.
