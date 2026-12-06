# AGENTS.md

Use `bun` (never `node` or `npm`) for project scripts, tests, and bundling; `gts lint` and `gts fix` are the sole Node-based exception. Install with `bun install --frozen-lockfile`, rebuild gitignored bundles under `plugin/fixate-on/` with `bun run bundle` before packing or reloading hosts, and run `bun run release:check` before releasing.

## Repo rules

- **Test behavior, never source text — no meta-tests or synths.** Delete meta-tests on sight and never write new ones. Synthetic text-checkers (such as the purged `identity-constants.test.ts`, source/doc/comment/vocabulary scrapers, refactor-ticket assertions, `.d.ts` regex parsers, CI-YAML checks, and bash-script grep-locks) assert text patterns rather than executing behavior, break on harmless edits, and create false confidence while masking real bugs.
- **Keep tests hermetic.** Pass an explicit `directory` in every test touching persisted state so `hydrateStoreFromDisk` (`src/tui-disk-state.ts`) never falls back to `process.cwd()/.opencode/goals`.
- **No deprecations.** Strictly remove obsolete exports, aliases, options, flags, code paths, docs, and tests instead of deprecating them or keeping compatibility shims.
- **Clean, timeless docs.** Keep documentation concise and useful without session context: no execution logs, arcane IDs, item counts, arbitrary numbering, or internal process narration.
- **Diagnose host bugs from host records and source.** Reconstruct host↔plugin defects from persisted host databases and the exact OpenCode source version rather than guessing from symptoms; ask the user if the host source is unavailable.

## Architecture and vocabulary

- **Enforce rules in code, not prompts.** Track thresholds, gating conditions, and state-machine invariants mechanically rather than relying on advisory prompt text.
- **Keep verifiers, faults, brakes, and triage distinct.** The verifier is a fallible **judge** model whose **attestation** cites verifier and evidence — never plugin-run workspace commands. Operational failures (**faults**), mechanical bounds (**brakes**), and advisory triage are never verdicts and must neither halt/settle goals directly nor trap finished goals in infinite loops.
- **Plain language, visible decisions, vendor-neutral naming.** `/goal <objective>` must work with zero flags (flags are optional overrides), decisions and state transitions must be visible in conversation or companion UI rather than buried in logs, and public names/types/docs describe behavior rather than providers.
- **Ordinary human input holds without pausing.** Leave goals active while the host answers ordinary user messages; only explicit stop directives or brakes pause.
- **Goals are session-scoped.** One session owns each goal in memory and on disk; forking copies live goals with minted `goalId`s so multiple OpenCode processes share a worktree safely.

Banned vocabulary (asserts certainty that does not exist): *proven*, *verified-complete*, *promised*, *oracle*, *classifier*, *auditor* (as verifier synonym), *safety stop*, *load flake*.

## File structure

- TypeScript only (`.ts` source, `.tsx` Solid render components compiled via `scripts/bundle.ts`; no `.js` source).
- No `index.ts` barrels; import directly from defining modules and keep `src/` imports strictly acyclic.
- Split cohesive modules along clean dependency seams around ~900 lines; colocate unit tests as `test/<module>.test.ts`.

Pointers: [README.md](README.md#goal-command-reference) (commands and [OpenCode 2.x `/goal` wiring](README.md#goal-on-opencode-2x)), [docs/tui-integration.md](docs/tui-integration.md), [docs/releasing.md](docs/releasing.md), and [docs/release-test-plan.md](docs/release-test-plan.md).
