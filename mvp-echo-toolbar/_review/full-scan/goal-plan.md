# Plan: architecture audit, then model registry, driven by `/goal`

_2026-12-15. How `/goal` works is from the Claude Code docs (https://code.claude.com/docs/en/goal, fetched through Context7 `/websites/code_claude`), not from memory._

## What `/goal` does (verified in the docs)
- `/goal <condition>` sets a completion condition and starts a turn at once. A new goal replaces an active one. `/goal clear` removes it.
- After every turn a separate model checks the condition. Not met: another turn starts. Met or judged impossible: the goal clears and a note is recorded.
- The checker only reads the conversation. It does not run commands or open files. So the condition must be something the transcript can show: command output pasted in, not a claim.
- A good condition has one measurable end state, a stated check (for example "`npm run gate` exits 0") and constraints that must not change. Add a turn limit ("or stop after 25 turns") to bound it.
- Only the user can type `/goal`; the assistant cannot start it.

## Goal 1: audit (read-only), then decide
Questions the audit answers, one row each, every row marked Verified / Read from code / Not found, with file:line and an MM3 run id:
1. Model pluggability, CPU: where a new model touches code (known: `local-model-manager.js` folder name, sidecar args).
2. Model pluggability, WebGPU: where a new model touches code (known: worker model id, manifest, cache keys, release URL).
3. State management: one state record, every status has an exit, tables tested (P3, P8).
4. Memory and VRAM: what is held after a load, what is released on switch and on dispose, what is leaked on repeated dictation (cannot be measured on Linux; say so).
5. Speed and efficiency: which numbers exist (`[timing]` marks) and which do not (no Windows baseline).
6. WebGPU-first: is the GPU engine always chosen when it works? Today a saved choice, a failed or unusable verdict, or a probe timeout can leave the CPU engine selected. The rule "always use WebGPU when available" needs to be written down and tested. Note `.claude/rules/stt.md` still describes an older engine priority.

```
/goal `_review/full-scan/architecture-audit.md` has one row each for CPU model pluggability, WebGPU model pluggability, state management, memory and VRAM, speed, and WebGPU-first selection; every row has file:line evidence, an MM3 run id and a verdict (ok, gap or unknown); `git diff --stat -- mvp-echo-toolbar/app` prints nothing; `npm run gate` output is shown with exit 0; or stop after 25 turns
```

## Goal 2: model registry (only after Goal 1 is read and approved)
No behaviour change. One data row per model (id, engine, files, sizes, sha256, licence, label). New models then need a row, not a code edit. Downloads keep today's rules (never delete on failure).

```
/goal a model registry holds every model id, file list, size, hash and engine; `/usr/bin/grep -rnE "parakeet-tdt|tdt_ctc" mvp-echo-toolbar/app` prints nothing outside the registry and tests; a test shows the default engine and model choice are unchanged; `npm run gate` output is shown with exit 0 and no fewer tests than before; nothing is committed; or stop after 40 turns
```

## Goal 3: WebGPU-first rule (small, after the audit row 6)
```
/goal a pure function decides the engine, WebGPU whenever it is available and not condemned, and a test table covers saved choice, failed load, timeout and no GPU; `npm run gate` output is shown with exit 0; or stop after 15 turns
```

## Not a goal (needs the Windows machines)
The zero-code probe of the official sherpa archives (TODO 25), and every claim about speed, VRAM and whether a new model wins. Those need `[timing]` logs and the harness in `FULL_SCAN_PLAN.md`.

## Rules for every goal
Subagent results are summaries: paste the real command output into the conversation so the checker can see it. No commits or pushes inside a goal; the maintainer approves them. Stop at the turn limit and report what is left.
