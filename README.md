# typebreak

Zero-config, TypeScript-compiler-backed public API breaking-change and SemVer gate for TypeScript and npm libraries.

Think **`cargo-semver-checks` for TypeScript and npm**. `typebreak` loads both your baseline release and candidate build into a single dual-root TypeScript `ts.Program`, diffs `package.json` entrypoints and `.d.ts` exports with `checker.isTypeAssignableTo`, computes the required SemVer bump, and generates a minimal TypeScript consumer proof for every breaking change.

## Quickstart

```bash
# Compare the current built package against its latest published npm version
npx @veillelabs/typebreak check

# Compare against an explicit npm version, tarball, git ref, or directory
npx @veillelabs/typebreak check --baseline npm:my-lib@1.2.0
npx @veillelabs/typebreak check --baseline ./my-lib-1.2.0.tgz
npx @veillelabs/typebreak check --baseline git:v1.2.0
npx @veillelabs/typebreak check ./packages/core --baseline ../baseline-core

# Enforce an expected SemVer bump and emit a PR-ready Markdown report
npx @veillelabs/typebreak check --expect minor --format markdown
```

## CLI Flags

- `typebreak check [candidateDir]` (default: current directory)
- `--baseline <spec>` — `npm:<pkg>@<ver>`, `<pkg>@<ver>`, `.tgz` path, `git:<ref>`, or local directory (default: `npm:<name>@latest`)
- `--expect <none|patch|minor|major>` — fail if the required bump exceeds the expected bump (defaults to inferring from `baselineVersion → candidateVersion` when versions differ)
- `--format <terminal|json|markdown>` — output format (default: `terminal`)
- `--fail-on <major|minor|mismatch>` — exit-code policy (default: `mismatch` when `--expect` is set or candidate version > baseline version, otherwise `major`)
- `--strict-peer` — treat any tightened peer dependency constraint as `major` even for optional peers

Exit codes: `0` pass, `1` policy violation, `2` usage or runtime error.

## Reading the results

Check the export count and warnings before relying on a pass. A package without usable declarations can still pass the manifest checks. Terminal and Markdown reports preview up to 20 warnings. Use `--format json` to retain every warning in `result.warnings`.

For versioned export conditions such as `"types@>=5.5"`, Typebreak uses its installed TypeScript compiler to select declarations in package order. It tries the import path first and falls back to require if it finds no declaration. A single run checks one compiler version and one declaration per subpath.

A re-export that changes from `export { Client }` to `export type { Client }` breaks consumers that instantiate the class. Typebreak checks the public alias as well as the underlying declaration, including dependencies referenced by `import("./model.js").Model` and `import M = require("./model.js")`.

## GitHub Actions

```yaml
name: API SemVer Gate
on: [pull_request]

permissions:
  contents: read

jobs:
  typebreak:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci && npm run build
      - run: npx @veillelabs/typebreak check --baseline npm:${{ vars.PACKAGE_NAME }}@latest --format markdown
```

## What It Checks

- **Exports & values (Liskov substitution):** removed exports, narrowed parameters, added required parameters, widened returns, removed return properties, overload removals, value-to-type downgrades.
- **Types & generics:** incompatible `type`/`interface` input or output changes, added required generic type parameters, removed type parameters, tightened generic constraints, newly added optional properties (`minor`).
- **Classes & enums:** non-abstract → `abstract`, constructor visibility narrowing, `protected` member changes, `enum` member removals / value changes, `const enum` ↔ `enum` switches.
- **`package.json` manifest:** removed `exports` subpaths, dropped `import`/`require`/`types` conditions, removed `bin` entries, raised `engines.node` floors, tightened/new required `peerDependencies`, `"type"` flips without dual `exports`.
- **Low false positives:** identical refactors (`type` vs `interface`, moved internal `.d.ts` files, unchanged classes with `private`/`#private`/`protected` members, identical `enum`s and `unique symbol`s) produce no breaking changes.

## License

MIT
