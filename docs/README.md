# Documentation map

Start here to find the canonical document for a topic. There is one home per fact; the four documentation trees are split by audience and genre:

- [`manual/`](../manual/README.md) - end-user manual for installing and using gemini-advice; it never describes codebase internals.
- [`docs/`](README.md) - reference on how the repository, extension and bridge are shaped, for anyone working on the codebase.
- [`agents/skills/`](../agents/skills/) - task procedures for agents and contributors: install, extension development, testing.
- [`plans/`](../plans/0000-template.md) - design proposals and ledgers; plans are historical design records, not specs.
- [`skills/gemini-advice/SKILL.md`](../skills/gemini-advice/SKILL.md) - the agent-facing skill that teaches when and how to use the Gemini MCP tools.

## End users

| Document | Covers |
| --- | --- |
| [manual/README.md](../manual/README.md) | Manual index and what gemini-advice does. |
| [manual/install.md](../manual/install.md) | Self-contained Linux x64 release binary download, `gemini-advice setup`, updating, uninstalling, experimental Firefox and the source-checkout contributor path. |
| [manual/usage.md](../manual/usage.md) | The six Gemini tools, examples, bounded waits and job handles, results, settings, privacy and untrusted output. |
| [manual/troubleshooting.md](../manual/troubleshooting.md) | Native host, connection, tab group, timeouts, sign-in/CAPTCHA, rate limits, media capture and reinstall fixes. |
| [manual/faq.md](../manual/faq.md) | Quick answers: API vs web app, owned window, `generating` vs `timeout`, setup backups, tokens, reboot behavior, media, privacy and platform support. |

## Agents

| Document | Covers |
| --- | --- |
| [AGENTS.md](../AGENTS.md) | Canonical repository contract, invariants, verification gates and task-guide links. |
| [agents/skills/install.md](../agents/skills/install.md) | The single copy-paste prompt and safe agent procedure for downloading the release binary and installing the whole project. |
| [skills/gemini-advice/SKILL.md](../skills/gemini-advice/SKILL.md) | When and how agents consult Gemini: six-tool surface, Chat versus Task, bounded waits, approvals, budgets and the skeptical workflow. |
| [agents/skills/extension-development.md](../agents/skills/extension-development.md) | Read before changing manifests, content scripts, background code, the owned tab pool or anything coupling the extension to the bridge. |
| [agents/skills/testing.md](../agents/skills/testing.md) | Read before changing checks, tests or the verification harness. |
| [README.md](../README.md#for-agents) | The repository README's agent section: quick links, commands and invariants. |

## Reference

| Document | Covers |
| --- | --- |
| [docs/bridge.md](bridge.md) | Architecture, components, end-to-end request, wire formats and limits, release/installer setup, paths, extension identity, token/auth, OpenCode configuration, tools, results, bounded waits, security and troubleshooting. |
| [docs/extension.md](extension.md) | Browser targets, identity/version, permissions and host access, content scripts, security/CSP, runtime architecture, Task/Chat surface, latency/concurrency, staging/loading, validation. |
| [docs/file-layout.md](file-layout.md) | Top-level repository map, extension and source staging flow, every runtime directory, bridge, scripts (including release CLI/build), skills and tests. |
| [docs/testing.md](testing.md) | Suite map (static, unit, gated browser e2e), non-cheating rules, direct commands, runner contracts, adding checks, CI and browser verification. |
| [test/extension.d/README.md](../test/extension.d/README.md) | Gated browser e2e harness, mock Gemini page, safety/isolation rules and commands. |

## Design and history

| Document | Covers |
| --- | --- |
| [plans/0001-gemini-advice-extension.md](../plans/0001-gemini-advice-extension.md) | Architecture, options, risks, live proofs and remaining gates. |
| [plans/0001-swarm-ledger.md](../plans/0001-swarm-ledger.md) | Research swarm ledger. |
| [plans/0002-build-ledger.md](../plans/0002-build-ledger.md) | Build waves, measured latency/concurrency work, verification evidence and known limitations. |
| [CHANGELOG.md](../CHANGELOG.md) | Notable user-visible changes under `[Unreleased]` and release history. |

## Conventions

When behavior changes, update the matching document in the same change and keep one canonical home for every fact. Write prose in full lines rather than hard-wrapping at a fixed width; use two-space indentation, UTF-8, LF and a final newline. Record user-visible changes under `## [Unreleased]` in [CHANGELOG.md](../CHANGELOG.md). Screenshots and recordings belong in pull requests, not the repository. Run `npm run check:docs` (or `python3 scripts/check-doc-links.py`) after editing links.
