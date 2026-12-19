# Build swarm ledger — gemini-advice extension

- **Status:** build swarm complete (100 build subagents, IDs 70–170); implementation verified by static + unit suites and real-browser mock e2e; remaining known limitations recorded below.
- **Mode:** implementation in progress on `opencode-go/subq-savant-1.4-free`
- **Target:** Chromium/Brave Origin 159 v1; Firefox template experimental
- **Count target:** 100 build subagents (IDs 70–169) in waves; all agents on `opencode-go/subq-savant-1.4-free`
- **Product requirements added 2026-12-19:** dedicated non-intrusive tab group/window (like `opencode browse`; never steal focus or interrupt browsing); bounded fail-fast advice calls so agents never hang waiting for Gemini; fast event-driven completion and accurate turn-scoped predicate; first-class Gemini **Tasks** surface support (`gemini.task` / `surface:"task"`, VM tasks, slower, approvals/parked) with agent guidance to choose Task vs Chat appropriately.
- **Plan:** [`0001-gemini-advice-extension.md`](0001-gemini-advice-extension.md)

## Wave 1 — shared contracts/core (agents 70–81)

| Agent | Session | Assigned files | Status |
| --- | --- | --- | --- |
| 70 | `ses_d70e616fbffeq1NMlUOErW012n` | `extension/lib/protocol.js`, `bridge/protocol.mjs` | running |
| 71 | `ses_d70e616f7ffewxniq6dOEiaL4k` | `extension/content/gemini-parser.js` | running |
| 72 | `ses_d70e616e1ffezGUBf5vl9SNLLe` | `extension/content/selectors.js` | running |
| 73 | `ses_d70e616dfffezVPJ8TiaNxbuj6` | `extension/content/editor.js` | running |
| 74 | `ses_d70e616d7ffe7BudW1pQl2olhB` | `extension/content/completion.js` | running |
| 75 | `ses_d70e616d3ffe9jpgFtLXxZpu61` | `extension/content/extract.js` | running |
| 76 | `ses_d70e616d0ffeEC2YAlYsk7rZKJ` | `extension/lib/jobs.js` | running |
| 77 | `ses_d70e616cdffehH9MJ9ft5WBti8` | `extension/lib/store.js` | running |
| 78 | `ses_d70e6156cffebayklGd0G2nBZT` | `extension/lib/watchdog.js` | running |
| 79 | `ses_d70e6156affesnADwj9gjhZLtJ` | `extension/lib/framing.js`, `bridge/framing.mjs` | running |
| 80 | `ses_d70e61564ffeb4LFQ7kVbrLn9Y` | `manifests/chrome.json`, `manifests/firefox.json` | running (permissions updated incl. tabs/tabGroups) |
| 81 | `ses_d70e61561ffer0cME0Ysqfl7xt` | `scripts/check-scaffold.mjs`, tooling fixtures, stage text | running (permissions updated incl. tabs/tabGroups) |

## Task-surface research agent (82)

| Agent | Session | Scope | Status |
| --- | --- | --- | --- |
| 82 | `ses_d70e3f2f4ffeA8On30VI81bSJV` | completed — Gemini Task is composer mode via Chat/Task `gem-segmented-button button[aria-pressed]` (not in Temporary Chat; `/scheduled` separate; trivial Task completed ~30 s, answer 4, `[role=status]` "Thinking it through…", tooltip "In progress", processSession + batchexecute, tab closed); report `/tmp/opencode/build-reports/82-task-surface.md` |

## Wave 2 — runtime/UI/bridge (agents 83–96)

Planned disjoint ownership:
82 `extension/content/gemini-main.js`; 83 `extension/content/gemini-isolated.js`; 84 `extension/lib/bridge.js`; 85 `extension/lib/tabs.js`; 86 `extension/background.js`; 87 popup files; 88 sidepanel files; 89 options files; 90 `extension/content/attachments.js`; 91 `bridge/native-host.mjs`; 92 `bridge/mcp-server.mjs`; 93 `bridge/install.mjs`; 94 `bridge/config.mjs` + `bridge/log.mjs`; 95 `skills/gemini-advice/SKILL.md`.

## Waves 3–6 — tests/docs/review/fix/QA (agents 96–169)

96–110 unit/e2e tests + docs; 111–140 independent auditors; 141–160 fixers; 161–169 final QA/cleanup.

## Final outcome (2026-12-20)

All 100 build subagents (IDs 70–170) were launched on `opencode-go/subq-savant-1.4-free` across implementation, test, documentation, audit, and fixer waves. The tables above capture launch-time state; this section records the final verified state.

- **Tests (final, fix round included):** `./test/all` exit 0 — static suite 5/5 (shellcheck skipped only because not installed), tooling cases 96 checks; unit suite 13/13 files, 825 tests, 0 fail, 0 skip, 0 todo. `npm run check` valid with pinned ID `pmmdhfddglheeneepgmodfmioghcihin`.
- **Real-browser e2e:** `GEMINI_ADVICE_E2E=1 node --test test/extension.d/e2e-mock.test.mjs` — 25 pass, 0 fail, 1 documented skip in disposable headless Brave Origin 159: original load/wiring/completion plus soft-release job continuation and later `gemini_result`, tool chips/nested Canvas/cross-tool negative/unknown-tool fail-closed, Temporary Chat auto-exit/no-leak/reply-refusal, approval click-once/disabled/reject/upsell-zero and report completion, and blob/offscreen media capture into scratch Downloads with verified SHA-256. The one skip is page-initiated native download interception because headless Chromium does not dispatch `downloads.onDeterminingFilename` for page downloads; that path remains a headful/live gate. All scratch/browser processes removed.
- **Fixes verified:** duplicate content-script URL across MAIN/ISOLATED removed (selectors now ISOLATED-only; validator rejects duplicates); protocol/envelope state aliases + `generating`, files/tools params, approval metadata, media bytes/sha256, CommonMark sanitizer bypass fixes, metadata-only envelopes; background reply/message, context/files/tools/approval/paging/soft-wait release/watchdog/bridge-scope/media-capture fixes; performance memory/observer scoping; transport install/config/host/MCP hardening (soft-wait cancel reason, approve tool, SIGTERM/maxInflight/origin pin); content approval reattach, media handshake, tool identity/checked-state retry, Temporary Chat exit; UI canonical state/sender validation/media options; runner trap leaks fixed; validator pins script order/parity/extension ID/orphans and offscreen pairing.
- **Known limitations (honest):** the fix round closed the four recorded gaps: soft wait now returns `state:"generating"` with a live `job_id` (a typed `timeout` remains for transport deadline/stall); generated-media capture is implemented for Chromium (blob/offscreen fully tested, page-initiated native-download interception is a headful/live gate; Firefox stays URL-only); Deep Research / Task approvals use `gemini_approve`; tool selection plus Temporary Chat routing verify or exit before sending. Remaining gates: live `/app` smoke is manual/gated and not run in automated tests; live Gemini download-control path, real Temporary Chat exit ladders and real tool menus need live proof; approval click memory across page reload relies on control presence (documented residual race); long chat has 180 s job ceiling and OpenCode's `timeout.execution` must exceed `wait_s + grace`; Firefox remains experimental. `full_path` stays reserved because full answers are durable and pageable through `gemini_result`.
- **Cleanup/commit:** all build scratch and temporary proof files removed; repo has no manifest.json at rest, no dist, no dependencies, no secrets; final changes committed with the implemented extension.

## Requirements notes for every wave

- **Non-intrusive tab group:** dedicated unfocused normal window (never focus/raise user window); create pinned, muted, active, autoDiscardable:false Gemini tab; group via `chrome.tabs.group` + `chrome.tabGroups.update` with title `gemini-advice` and a distinct color; never touch user tabs/conversations; no notifications/popups/toasts unless user opened UI or explicit requires_user_action; never steal focus.
- **No hangs:** every request has bounded deadline at MCP/client, host/UDS, SW watchdog, content turn; default chat wait bounded (short; e.g. `wait_s` default <=180s, streaming stall 120s, hard ceiling configurable); on timeout/transport loss return typed partial/timed_out/generating job handle, never unresolved Promise; bridge/MCP cancellation propagates; `gemini_status`/`gemini_result` only bounded calls.
- **Fast/accurate:** event-driven completion only; turn-scoped footer `.complete` + non-empty toolbar + no stopped marker + no stop/thinking/error + settle 600–1200ms foreground; no rAF; no polling; fail-fast.
- **Clean machine:** no browser-heavy agents in parallel; each browser test one short-lived disposable profile, scratch under `/tmp/opencode/build*`, cleanup processes/files; never touch user's real Brave Origin profile/port 9222; no fake tests.
