# Swarm ledger — gemini-advice research

- **Model for all agents:** `opencode-go/subq-savant-1.4-free`
- **Status detail:** research + gate-closing prototype round (agents 63–69) complete; implementation-ready for Chromium/Brave Origin with tracked caveats. No extension code implemented yet.
- **Final synthesis:** [`0001-gemini-advice-extension.md`](0001-gemini-advice-extension.md)
- **Workspace policy:** read-only repo during research; disposable browser profiles only; one short-lived headless browser at a time; scratch removed and processes killed; no fake tests or fabricated evidence.

| # | Topic | Session | Result |
| --- | --- | --- | --- |
| 01 | Gemini DOM and completion signals | `ses_d724c93dfffeDND5LTphT83t03` | completed — two frontends, selector/completion evidence, tabs/scratch cleaned |
| 02 | Gemini network/batchexecute layer | `ses_d724c93dcffetfRorsD0bXu8Vw` | completed — transport/framing/tap analysis |
| 03 | OpenCode custom tool/MCP integration | `ses_d724c93c4ffegEnSrYccK4njKg` | completed — MCP primary, timeout/output limits |
| 04 | Browser-to-OpenCode bridge transports | `ses_d724c93c2ffeC5kmjQs647oZNK` | completed — NM+UDS+stdio recommendation |
| 05 | MV3 service worker architecture | `ses_d724c93abffeOKFQ8VticMvL3b` | completed — SW lifecycle/state split |
| 06 | Prompt input automation | `ses_d724c93a2ffe5ufx2OHPkf7vkY` | completed + reconciliation — Quill live; runtime adapter needed |
| 07 | File attachment automation | `ses_d724c9397ffeyhyGTl72luaASU` | completed — hidden input/paste/CDP/bytes |
| 08 | Media output capture | `ses_d724c9394ffec62q5o771gUtZ4` | completed — native download interception |
| 09 | Tab/conversation orchestration | `ses_d724c9392ffesaM09YF9RG1DLJ` | completed — conversation ID, queue, leases |
| 10 | Brave Origin specifics | `ses_d724c938fffexLPaiqXepwEvjX` | completed + evidence appendix |
| 11 | ToS, anti-bot, account safety | `ses_d724c938cffemk5exylqYirFCO` | completed + addendum — policy quotes/risk register |
| 12 | OpenCode browse capability | `ses_d724c9388ffeSGU3H3QX7R36s5` | completed — measured tool/context overhead |
| 13 | Prior art survey | `ses_d724c931bffevZgvi1VUztSDcr` | completed + fact-check corrections |
| 14 | Skeptical agent/tool protocol | `ses_d724c9318ffeJAcCZDdRUUqp5i` | completed — tools, envelopes, budgets |
| 15 | Security threat model | `ses_d724c9315ffebtBIXrQaBokHyq` | completed — auth/permissions/output trust |
| 16 | Completion state machine | `ses_d724c9246ffedYFzxxXLHiJ41Z` | completed — positive-evidence C1–C9 |
| 17 | Real non-cheating test strategy | `ses_d724bdc81ffeCbLAasks6T1KLM` | completed — real harness + cheating rules |
| 18 | OpenCode headless/server events | `ses_d724bdc72ffec0T44nIx9zWMGg` | completed — live API/SSE/client-MCP findings |
| 19 | Gemini modes/tools UI | `ses_d724bdc71ffej14NdjEldAQQiD` | completed — control planes/test ids/jslog |
| 20 | Citations/web search extraction | `ses_d724bdc68ffeRgG0PjctMEHLYx` | completed — inline jslog metadata |
| 21 | DOM-to-markdown extraction | `ses_d724bdc63ffeGXeg9ETyqRhUjE` | completed — cloned-DOM serializer |
| 22 | CDP/chrome.debugger hybrid | `ses_d724bdc58ffeDax1PIvNvAiwlz` | completed — diagnostics-only verdict |
| 23 | Native messaging on Linux | `ses_d724bdc54ffepvc9rjndbsTUTt` | completed — paths/framing/stable ID |
| 24 | Local bridge protocol/code | `ses_d724bdc51ffeDu8q4kAeezoKci` | completed — WS/MCP protocol design |
| 25 | Extension UI/UX | `ses_d724bdc30ffeDL8Rdt11lR7rhs` | completed — push-driven console |
| 26 | Repo scaffold compliance | `ses_d724bdc2dffe4anyJntvZnvG15` | completed — validator/permissions/Firefox map |
| 27 | Auth/session/blocking states | `ses_d724bdc2bffeBtqqpq2KXZmxk3` | completed + reconciliation — auth model; Lexical/Quill variants |
| 28 | Untrusted output/prompt injection | `ses_d724bdc28ffejGtXIbW3Mt99ac` | completed — nonce envelope/sanitization |
| 29 | Live browser reconnaissance | `ses_d724bdc26ffeptf7rwomKSGEZY` | completed — read-only signed-in recon |
| 30 | Performance/observability design | `ses_d724bdb96ffe7cI8h1A2orw03k` | completed — timeline/SLOs/bench |
| 31 | Failure taxonomy/resilience | `ses_d724bdae1ffesLv3VawEsPmhXZ` | completed — WAL/AMBIGUOUS/retries |
| 32 | Deep Research/Tasks flows | `ses_d724bdadfffey9jFbJt4zNyEyX` | completed — server-side jobs/approval |
| 33 | MAIN-world interception/scripting | `ses_d724b555cffeqiFkzRHzkRcMDg` | completed — live CSP/fetch-hook proof |
| 34 | OpenCode skill guidance draft | `ses_d724b5558ffeGNsvkRVvaakY21` | completed — SKILL.md + transcripts |
| 35 | Live Brave/Chromium extension loading | `ses_d724b5489ffejd8HvCTCGG2btm` | completed — real headless load proof |
| 36 | Reverse-engineered Gemini protocol libs | `ses_d724b5486ffewBs5TEq2t9zNpv` | completed + fact-check corrections |
| 37 | Minimal MV3 manifest permissions | `ses_d724b5480ffeCuPh3o7e8TUSJ0` | completed — live WS/CSP/permission tests |
| 38 | Bridge deployment lifecycle UX | `ses_d724b5478ffeUmju9RJXb6As2G` | completed — daemon vs stdio deployment |
| 39 | Background tab throttling/signals | `ses_d724b5475ffeixvoxeMuzWA0xQ` | completed — visibility/freeze analysis |
| 40 | Adversarial red-team architecture | `ses_d724b5471ffesEPw6xn3H1vsDV` | completed — ranked risks/experiments |
| 41 | Live OpenCode MCP async tool test | `ses_d724aac28ffeIzwsRNqCELNSMn` | completed — 3.1 s event-blocked call proof |
| 42 | Agile implementation roadmap | `ses_d724aac26ffeo1HqpQL272Ece2` | completed — slices/kill criteria |
| 43 | Live Gemini public DOM recon | `ses_d724aac24ffesHLxUqH7s8JKz1` | completed — anonymous shell selectors |
| 44 | Independent fact-check of 13/36/11 | `ses_d7247f1fdffecJkyVPYZgbi2vu` | completed — citations verified/minor fixes |
| 45 | Architecture comparison | `ses_d7247f1faffeVhGRRv6uChmWXo` | completed — UI-first + passive observer |
| 46 | Final architecture decision memo | `ses_d723c22fbffe2jJS7wmIwKxKNO` | completed — decisions/fallback ladder/experiments |
| 47 | Research sufficiency / gaps audit | `ses_d723c22f9ffefdXu4Bouoe3a7D` | completed — conditional GO S0, no-go broad build |
| 48 | Minimal-v1 implementation blueprint | `ses_d723c22f6ffenXc0NAZiZMWQwQ` | completed — files/manifest/protocol/gates |
| 49 | Live guest `/app` proof | `ses_d723b2abbffebX2tINfOPlDdFg` | completed — send, hook, DOM completion PROVEN |
| 50 | Live signed-in `/app` proof | `ses_d72315756ffeh52uguAc5d21g3` | completed — Temporary Chat prompt/reply, processSession |
| 51 | Native messaging + SW keepalive | `ses_d72315753fferE4ci1bXkauuLt` | completed — NM/UDS/45 s keepalive PROVEN |
| 52 | Hidden-tab/freeze behavior | `ses_d72315743ffez5vHgDd0qTSTzY` | completed — visibility/freeze behavior PROVEN |
| 53 | OpenCode timeout/output cap | `ses_d72315741ffe91WDtqD2Sr8FDD` | completed — 12 h timeout, 51,200-byte cap |
| 54 | JSPB/WebChannel parser proof | `ses_d7231573effe838Azd24DnZy8Y` | completed + fixture addendum — dual conventions |
| 55 | Bridge protocol prototype | `ses_d723156a7ffecGm6ZRxtwqyFx8` | completed — 14/14 scenarios |
| 56 | MITMproxy live Gemini capture | `ses_d722cfa66ffeROTkAFlmvBW3mJ` | completed — WebChannel framing, no XSSI, open downlink |
| 57 | Logged-in Pro capability inventory | `ses_d722b5585ffea1ayYS56HuUSWO` | completed — Google AI Pro modes/tools/upload |
| 58 | Logged-in Deeper analysis proof | `ses_d7228f796ffeAHTurkG8K5qmA8` | completed — Neon High prompt `DEEPER_OK` |
| 59 | Logged-in file upload proof | `ses_d7223e30dffeiWdsMRJnmdX8qR` | completed — txt upload answered `PONG42` |
| 60 | Logged-in image generation proof | `ses_d72216148fferfzS7AXve4YfqF` | completed — 1024×1024 generated image/capture |
| 61 | Logged-in Deep Research proof | `ses_d721b3b9cffekd8F02IXlUNTeh` | completed — plan→auto-start→report ~375 s |
| 62 | Brave Origin binary native-messaging proof | `ses_d72192740ffeQJuftfbhG2uzlC` | completed — Origin path, 40 s keepalive, sidePanel API |
| 63 | Live Pro 10-case completion + upload suite | `ses_d72061fc6ffeqJnxpW15Cgxs50` | completed + retest — 8 direct pass, follow-up PASS, trusted-click stop PASS; predicate fixes; DataTransfer upload `QAT42`; tabs closed |
| 64 | Real MV3 e2e mock harness | `ses_d72061fc4ffeDCNKEBInXDznnH` | completed — 86/86 checks; real SW/MAIN/ISOLATED wiring, parser, predicate, extraction, SW stop/recovery; cleaned |
| 65 | Origin native messaging + UDS + SW death | `ses_d72061fbcffe0K6R3jDKNzfgkY` | completed — PASS A/B/C/D; 1.5 MB chunk hash; host dies ~105 ms, content wake +3.2 s/alarm 30 s, 0 dupes; cleaned |
| 66 | Media downloads + offscreen BLOBS | `ses_d72061fb8ffe50rCGAkfJa149l` | completed — 35/35 checks; downloads interception, allowlist/sanitize, offscreen blob capture; cleaned |
| 67 | WebChannel payload/marker investigation | `ses_d72061fb2ffelsLf5XGxtauX9B` | completed — primary implementations cross-validated; dual-format/fail-open probe 17/17; live decode still pending; custom script removed |
| 68 | Installer/security prototype | `ses_d7205eac2ffezu8k10EJKmKrI7` | completed — 107/107 checks; ID derivation, manifest, modes, idempotency, rollback, tamper, symlink refusal; cleaned |
| 69 | Pure job reducer + turn FSM | `ses_d7205eabfffeaW2kyln1c41WFF` | completed — 67/67 checks; no-timer guard; two real diagnostic bugs fixed; cleaned |
