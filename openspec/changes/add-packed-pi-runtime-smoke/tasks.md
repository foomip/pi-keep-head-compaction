# Tasks

All tasks below are future implementation and manual execution work. None
has been performed while authoring this proposal.

## 1. Preconditions and base recheck

- [ ] 1.1 Recheck the two newer `main` commits (package metadata and CI only)
      against the assigned base and confirm no packaging or host-API
      assumption in this change is invalidated before implementation
- [ ] 1.2 Confirm target host Pi CLI, npm and Node versions and probe the
      host-version prerequisites in `design.md`; record supported and
      unsupported capabilities without claiming compatibility

## 2. Harness scaffolding (outside the shipped `files` list)

- [ ] 2.1 Add a reproducible `npm pack` step that writes only to a
      temporary directory, leaves the source tree unmodified, and records
      package version, git HEAD, Node/npm/Pi versions, tarball filename,
      size, SHA-256 and inspected file list and packaged `package.json`
- [ ] 2.2 Add isolated host launcher with a temporary clean `HOME`,
      profile, session store and project config, `PI_HOLOMEM_RECALL=0`, and
      loading only the exact packed tarball by SHA-256; no live profile,
      shared memory, real credentials, internet model, paid endpoint or
      personal data
- [ ] 2.3 Add deterministic loopback test provider with synthetic key and
      marked synthetic entries, recording model, auth metadata, attempt
      counts and the ordered input markers of each summarization request,
      without replacing the `session_before_compact` hook or Pi's
      compaction machinery
- [ ] 2.4 Add deterministic pass/fail cleanup of temporary roots and the
      provider process, emitting the sanitized structured evidence to a
      caller-controlled output path or stdout before deleting the temporary
      evidence root, with no live profile or shared-memory mutations

## 3. Positive real-host scenarios

- [ ] 3.1 Verify real host discovery of packed bytes and `/keep-head-status`
      reporting role, config sources, configured/scaled budgets, head
      status, cumulative file counts, summarizer model and last outcome,
      without mutating session state
- [ ] 3.2 Verify first compaction sends the expected ordered middle input
      markers (no head or tail marker), preserves the marked head verbatim
      inside `<verbatim-conversation-start>`, summarizes the middle once
      logically, keeps the tail verbatim in order, drops/duplicates no
      entry, and writes the version-2 `details` marker plus role/budget
      confirmation notice
- [ ] 3.3 Verify smaller and larger `tailTokens` against the native
      `firstKeptEntryId` baseline, including the split-turn preparation
      where supported
- [ ] 3.4 Verify repeated compaction carries byte-identical `headText`,
      sends the prior middle summary as the update input with no
      `<verbatim-conversation-start>` block or head markers, unions
      cumulative `readFiles`/`modifiedFiles`, and duplicates or loses no
      marked entry
- [ ] 3.5 Where supported by the isolated host, verify project config
      precedence, `PI_KEEP_HEAD_TOKENS` and `/keep-head-status` after a
      stand-down and under `PI_SUBAGENT_CHILD=1`

## 4. Negative scenarios and evidence

- [ ] 4.1 Inject host credential-resolution failure (isolated host
      credential config, distinct from endpoint rejection), endpoint HTTP
      authentication rejection, provider error exhausting retries and
      empty/unusable summary; verify observable safe stand-down from real
      host output without intercepting the hook, no marker or false
      success, and evidence naming the cause
- [ ] 4.2 Where retry settings are observable, verify transient first
      failure followed by a successful retry, distinguishing logical
      once-only middle coverage (ordered input markers and emitted history)
      from provider request counts
- [ ] 4.3 Demonstrate separately, where supported, a successful native
      `session_compact` fallback after stand-down and a final host failure
      via `session_compact_failed`; report unsupported capabilities
      explicitly as unverified
- [ ] 4.4 Emit the sanitized structured evidence record to a caller-controlled
      output path or stdout before any temporary evidence root deletion (on
      pass, fail or blocker), with versions, artifact identity, synthetic
      inputs, real host notifications/status output, provider request log,
      resulting entries, assertion results and a real-versus-simulated
      coverage breakdown
- [ ] 4.5 Emit RUNTIME-UNVERIFIED with the specific blocker whenever a real
      host or a required host capability cannot run, and never report
      unverified scenarios as passing
