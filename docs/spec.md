# typebreak Specification

## Purpose

`typebreak` compares a candidate TypeScript/npm package build against a baseline release using the real TypeScript compiler (`ts.Program` + `ts.TypeChecker`), reports every public API and `package.json` manifest change, computes the required SemVer bump (`none`, `minor`, or `major`), and emits a minimal TypeScript consumer reproduction proof for each breaking change.

## Layered Architecture

- `src/core/`: Pure SemVer, manifest diffing, nominal `.d.ts` normalization, dual-root virtual `ts.Program`, compiler-backed export comparison, and check orchestration. Cannot import `loader`, `report`, or `cli`.
- `src/loader/`: Zero-dependency `.tgz` extraction (with Zip Slip protection) and resolution of local directories, tarballs, `npm:` specs, and `git:` refs. Cannot import `report` or `cli`.
- `src/report/`: Terminal, JSON (`schemaVersion: 1`), and Markdown PR comment formatters. Cannot import `loader` or `cli`.
- `src/cli/` handles CLI arguments, package cleanup and compiler worker isolation. Exit codes are `0` for a pass, `1` for a policy violation and `2` for incomplete checks or errors.

### Incomplete checks

If the compiler worker reports `ERR_WORKER_OUT_OF_MEMORY`, the CLI makes one attempt in a new worker to compare manifests, top-level export names and runtime value removals. This skips structural checks and namespace traversal. A successful retry returns partial findings with `incomplete: true`, `ok: false` and exit code 2. Its duration includes both attempts. Other errors and failed retries remain runtime errors.

### Uninspectable packages

A package is inspectable when at least one declaration entrypoint resolves on disk. When a package declares declaration files that it does not ship — for example a candidate whose `dist/` output was never built — typebreak reports the exact package-relative path it expected, the absolute path it looked at, and the manifest field that declared it. The report carries these in `result.errors`, the terminal and Markdown reports render them in an `Errors` section, `ok` is `false` and the CLI exits with code 2: the check could not produce a verdict. This is distinct from a package that genuinely publishes no declaration files, which only produces a warning because there is no public API to compare.

## Soundness Rules

### Value Exports (Liskov Substitution)

Replacing `oldValue: OldType` with `newValue: NewType` is backwards-compatible iff `checker.isTypeAssignableTo(newType, oldType)` is `true`.

- Contravariant parameters: widening a parameter or adding an optional parameter is `minor`; narrowing a parameter or adding a required parameter is `major`.
- Covariant returns: narrowing a return is `minor`; widening a return or removing a return property is `major`.
- Mutually assignable types are unchanged (`none`), avoiding false positives on refactors (e.g., `type` vs `interface`, re-exports moved between internal `.d.ts` files).

### Type Exports (`interface`, `type`, `class` instance type)

Checked in both directions:

- `!candToBase && !baseToCand`: `major` (`type/incompatible-change`).
- `!candToBase`: `major` (`type/output-incompatible`).
- `!baseToCand`: `major` (`type/input-incompatible`).
- `candToBase && baseToCand`: check top-level properties for newly added optional properties (`minor`, `type/optional-property-added`); otherwise unchanged.

### Nominal Normalization

Because baseline and candidate live under separate virtual roots (`/__typebreak_baseline__/` and `/__typebreak_candidate__/`), `src/core/normalize.ts` normalizes declaration text used inside the comparison program:

- `private` class members and `#private` fields become a deterministic class-scoped brand property so identical classes remain assignable while still distinct from plain object literals.
- `protected` class members become public `__tb_protected_<name>` members so unchanged protected contracts pass while removals or changes are caught as `major`.
- `unique symbol` declarations become deterministic literal string brands so computed keys stay comparable.
- `enum` and `const enum` declarations become structural branded unions and const object literals inside the comparison program, while direct enum AST comparison flags `const enum` ↔ `enum` changes, removed members, and changed constant values as `major` and added members as `minor`.

### Manifest Checks

- Removed `exports` subpath or wildcard pattern → `major`.
- Added `exports` subpath → `minor`.
- Removed condition (`import`, `require`, `types`, `default`) on an existing subpath → `major`.
- Removed/added `bin` command → `major` / `minor`.
- Raised `engines.node` minimum major version → `major`.
- Added required `peerDependencies` entry or tightened existing range → `major`.
- Changed `"type"` (`commonjs` ↔ `module`) without dual `exports` conditions → `major`.
