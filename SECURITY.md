# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |

## Reporting a Vulnerability

Please report security vulnerabilities privately via GitHub Security Advisories at
<https://github.com/CVamsi27/typebreak/security/advisories/new> rather than opening a public issue.

## Scope & Threat Model

`typebreak` reads `package.json`, `.d.ts` files, and optionally extracts `.tgz` tarballs or invokes `npm pack --ignore-scripts` / `git archive`.

- Tarball extraction strictly rejects path traversal (`..`), absolute paths, and symlink/hardlink escapes.
- External npm tarballs are downloaded with `--ignore-scripts` so package lifecycle scripts are never executed.
- TypeScript analysis runs with `noEmit: true` and does not execute user code.
