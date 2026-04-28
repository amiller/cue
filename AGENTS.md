# AGENTS.md

This file is the working guide for coding agents in this repository.

# Typescript packages instructions
## Project basics

- Package manager: `pnpm@10.33.2`
- Target runtime: Node `24.15.0`
- Repository focus: TypeScript packages under `packages/`
- Do **not** mix TypeScript work with the Python

## Getting the project running

Install dependencies:

```bash
pnpm install
```

Build the workspace:

```bash
pnpm build
```

Run the TypeScript test suite:

```bash
pnpm test
```

Run the primary server application:

```bash
pnpm server -- path/to/config.ts
```

Useful existing entrypoints:

```bash
pnpm demo:but-coach
pnpm playground:etherea
pnpm mcp
pnpm mcp:etherea
```

## Required development workflow

### Prefer TDD

Default to test-driven development for TypeScript changes:

1. Add or update the nearest colocated `*.test.ts` file first.
2. Make the smallest code change that satisfies the test.
3. Run `pnpm test`.
4. Refactor only after behavior is covered.

When fixing a bug, add the regression test next to the code that owns the behavior before changing implementation.

## Architecture rules

TypeScript packages should follow the current domain-driven layout:

```text
packages/<package>/src/
  index.ts
  application/
  modules/
  infrastructure/
  shared/
```

### Folder intent

- `src/index.ts`: package public API only
- `src/application/`: top-level application flows and primary entrypoints
- `src/modules/`: domain behavior grouped by responsibility
- `src/infrastructure/`: provider adapters, IO boundaries, external integrations
- `src/shared/`: cross-cutting types/constants/helpers that are still explicitly named

### Current examples

```text
packages/core/src/application/cue-harness.ts
packages/core/src/modules/attention/transcript-attention-window.ts
packages/core/src/modules/tools/tool-registry.ts
packages/core/src/shared/types/cue-protocol.types.ts
packages/server/src/application/cue-server.ts
packages/server/src/application/cue-server.cli.ts
packages/server/src/infrastructure/transcription/voxterm/voxterm-transcription-provider.ts
packages/mcp/src/application/cue-mcp.cli.ts
```

## Naming conventions

Names must be explicit, informative, and specific enough that the reader can predict responsibility before opening the file.

### Prefer names that state responsibility

- Good: `cue-server.cli.ts`
- Good: `transcript-attention-window.ts`
- Good: `voxterm-transcription-provider.ts`
- Good: `date.utils.ts`
- Avoid: `utils.ts`, `helpers.ts`, `misc.ts`, `common.ts`, `index.ts` as an implementation file

### Name files after the exact job they own

- File names should describe one clear responsibility
- If a file name starts becoming broad or hand-wavy, the file probably owns too much
- Prefer `speaker-turn-parser.ts` over `speaker.ts`
- Prefer `runtime-profile-patch-schema.ts` over `runtime.ts`
- Prefer `date-range-formatters.ts` over `utils.ts`

### Keep files small and bounded

- One clear responsibility per file
- A file should feel easy to explain in one sentence
- Split files when names start hiding multiple concerns
- Prefer more small explicit files over fewer vague ones
- If a file contains unrelated helpers, split them into separately named files

### Keep functions small and mostly functional

- Function names should say exactly what they do
- Prefer verbs and clear outcome names such as `buildTranscriptAttentionWindow`, `normalizeObservation`, or `parseVoxTermMarkdownLine`
- Prefer pure functions where possible
- Prefer functions that take inputs and return outputs without hidden state
- Push side effects to application/infrastructure boundaries
- Avoid large multi-purpose orchestration functions when small named functions will do
- If a function is hard to test, treat that as a signal to reduce side effects or split responsibilities

### Optimize for testability

- Write functions so they can be tested with direct inputs and expected outputs
- Keep branching logic in small named functions instead of burying it inside large handlers
- Prefer extracting decision logic into pure helpers and leaving IO in thin boundary functions
- When naming a function, choose a name that matches the test you expect to write for it

## Test placement rules

- TypeScript tests live next to the code they exercise as `*.test.ts`
- Do **not** add TypeScript tests back under the repo-level `tests/` directory
- Do **not** colocate TypeScript tests with Python tests

Examples:

```text
packages/core/src/modules/tools/tool-registry.ts
packages/core/src/modules/tools/tool-registry.test.ts

packages/server/src/application/cue-server.ts
packages/server/src/application/cue-server.test.ts
```

## Entry point rules

- Keep a clear primary entrypoint for each package
- `src/index.ts` should re-export public package APIs
- CLI/application entrypoints belong in `src/application/`
- Internal modules should not become the public API unless intentionally exported through `src/index.ts`

## Validation expectations

Before finishing TypeScript work:

```bash
pnpm build
pnpm test
```

## Editing guidance

- Preserve public imports such as `@cue/core` and `@cue/server` unless the task explicitly changes the package API
- Reuse existing domain folders before creating new top-level categories
- If shared code is needed, give it an explicit name under `shared/` rather than creating a vague dumping ground
- Keep documentation and commands aligned with the current entrypoints and folder structure

## In short

Build in small steps, prefer TDD, keep TypeScript tests colocated, use explicit names, maintain the domain-driven package structure, and keep the Python side separate unless explicitly asked otherwise.
