import type { BumpLevel, FailOnPolicy, OutputFormat } from '../core/types.js';

export type ParsedCommand =
  | { kind: 'help' }
  | { kind: 'version' }
  | {
      kind: 'check';
      candidateDir: string;
      baseline?: string;
      expect?: BumpLevel;
      format: OutputFormat;
      failOn?: FailOnPolicy;
      strictPeer: boolean;
      requireComparison: boolean;
    };

const VALID_BUMPS = new Set<BumpLevel>(['none', 'patch', 'minor', 'major']);
const VALID_FORMATS = new Set<OutputFormat>(['terminal', 'json', 'markdown']);
const VALID_FAIL_ON = new Set<FailOnPolicy>(['major', 'minor', 'mismatch']);

export function parseArgs(argv: readonly string[], cwd: string): ParsedCommand {
  if (argv.length === 0) {
    return { kind: 'help' };
  }
  const first = argv[0]!;
  if (first === '--help' || first === '-h' || first === 'help') {
    return { kind: 'help' };
  }
  if (first === '--version' || first === '-v' || first === 'version') {
    return { kind: 'version' };
  }
  if (first !== 'check') {
    throw new Error(`Unknown command "${first}". Expected "check", "--help", or "--version".`);
  }

  let candidateDir = cwd;
  let sawCandidate = false;
  let baseline: string | undefined;
  let expect: BumpLevel | undefined;
  let format: OutputFormat = 'terminal';
  let failOn: FailOnPolicy | undefined;
  let strictPeer = false;
  let requireComparison = false;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') return { kind: 'help' };
    if (arg === '--require-comparison') {
      requireComparison = true;
      continue;
    }
    if (arg === '--strict-peer') {
      strictPeer = true;
      continue;
    }
    if (arg === '--baseline' || arg === '-b') {
      baseline = requireValue(argv, ++i, arg);
      continue;
    }
    if (arg.startsWith('--baseline=')) {
      baseline = arg.slice('--baseline='.length);
      continue;
    }
    if (arg === '--expect') {
      const val = requireValue(argv, ++i, arg) as BumpLevel;
      if (!VALID_BUMPS.has(val)) {
        throw new Error(`Invalid --expect value "${val}". Expected none, patch, minor, or major.`);
      }
      expect = val;
      continue;
    }
    if (arg.startsWith('--expect=')) {
      const val = arg.slice('--expect='.length) as BumpLevel;
      if (!VALID_BUMPS.has(val)) {
        throw new Error(`Invalid --expect value "${val}". Expected none, patch, minor, or major.`);
      }
      expect = val;
      continue;
    }
    if (arg === '--format' || arg === '-f') {
      const val = requireValue(argv, ++i, arg) as OutputFormat;
      if (!VALID_FORMATS.has(val)) {
        throw new Error(`Invalid --format value "${val}". Expected terminal, json, or markdown.`);
      }
      format = val;
      continue;
    }
    if (arg.startsWith('--format=')) {
      const val = arg.slice('--format='.length) as OutputFormat;
      if (!VALID_FORMATS.has(val)) {
        throw new Error(`Invalid --format value "${val}". Expected terminal, json, or markdown.`);
      }
      format = val;
      continue;
    }
    if (arg === '--fail-on') {
      const val = requireValue(argv, ++i, arg) as FailOnPolicy;
      if (!VALID_FAIL_ON.has(val)) {
        throw new Error(`Invalid --fail-on value "${val}". Expected major, minor, or mismatch.`);
      }
      failOn = val;
      continue;
    }
    if (arg.startsWith('--fail-on=')) {
      const val = arg.slice('--fail-on='.length) as FailOnPolicy;
      if (!VALID_FAIL_ON.has(val)) {
        throw new Error(`Invalid --fail-on value "${val}". Expected major, minor, or mismatch.`);
      }
      failOn = val;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown flag "${arg}".`);
    }
    if (!sawCandidate) {
      candidateDir = arg;
      sawCandidate = true;
      continue;
    }
    throw new Error(`Unexpected extra argument "${arg}".`);
  }

  return { kind: 'check', candidateDir, baseline, expect, format, failOn, strictPeer, requireComparison };
}

function requireValue(argv: readonly string[], index: number, flag: string): string {
  const val = argv[index];
  if (val === undefined || val.startsWith('-')) {
    throw new Error(`Flag "${flag}" requires a value.`);
  }
  return val;
}

export function formatHelp(): string {
  return [
    'typebreak — TypeScript-compiler-backed public API breaking-change & SemVer gate',
    '',
    'Usage:',
    '  typebreak check [candidateDir] [options]',
    '  typebreak --version',
    '  typebreak --help',
    '',
    'Options:',
    '  --baseline, -b <spec>     Directory, .tgz tarball, npm:<pkg>@<ver>, or git:<ref>',
    '                            (default: npm:<candidate-package-name>@latest)',
    '  --expect <level>          Expected SemVer bump: none | patch | minor | major',
    '  --format, -f <fmt>        Output format: terminal | json | markdown (default: terminal)',
    '  --fail-on <policy>        Failure policy: major | minor | mismatch',
    '  --require-comparison      Exit 2 if no declaration entrypoints were compared',
    '  --strict-peer             Treat tightened optional peerDependencies as major',
    '',
    'Exit codes: 0 pass, 1 policy violation, 2 usage/runtime error',
  ].join('\n');
}
