#!/usr/bin/env node
/**
 * scripts/public-safety.mjs
 *
 * Zero-dependency public-safety scanner checking tracked and untracked non-ignored
 * text files for RFC1918 IPs, private OS/workspace paths, non-reserved .local
 * domains/emails, personal/internal references, and credential/secret literals.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

function parseArgs(argv) {
  const opts = {
    root: process.env.DOCS_LINT_ROOT || process.cwd(),
    excludeRaw: process.env.EXCLUDE_PATHS || process.env.DOCS_LINT_EXCLUDE || '',
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root' && i + 1 < argv.length) {
      opts.root = argv[++i];
    } else if (arg.startsWith('--root=')) {
      opts.root = arg.slice('--root='.length);
    } else if (arg === '--exclude' && i + 1 < argv.length) {
      opts.excludeRaw = argv[++i];
    } else if (arg.startsWith('--exclude=')) {
      opts.excludeRaw = arg.slice('--exclude='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node scripts/public-safety.mjs [options]',
          '  --root <dir>       Repository root (default: DOCS_LINT_ROOT or cwd)',
          '  --exclude <list>   Comma-separated relative paths/prefixes to skip',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown or incomplete CLI argument: ${arg}`);
    }
  }

  opts.root = path.resolve(opts.root);
  opts.excludes = opts.excludeRaw
    .split(',')
    .map((s) => s.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter(Boolean);

  return opts;
}

function isExcluded(relPosix, excludes) {
  for (const ex of excludes) {
    if (relPosix === ex || relPosix.startsWith(`${ex}/`)) return true;
  }
  return false;
}

function enumerateFiles(root) {
  try {
    const out = execFileSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return out
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
      .map((p) => p.replaceAll('\\', '/'));
  } catch {
    const files = [];
    function walk(dir) {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          files.push(path.relative(root, full).replaceAll('\\', '/'));
        }
      }
    }
    walk(root);
    return files;
  }
}

const DETECTOR_FILES = new Set([
  'scripts/public-safety.mjs',
  'tests/check-workflow-security.test.cjs',
]);

// Construct detector regexes dynamically so static scanners do not false-trigger on this source file.
const PEM_RE = new RegExp(['-{5}BEGIN ', '[A-Z ]*', 'PRIVATE KEY-{5}'].join(''), 'i');
const TOKEN_RE = new RegExp(
  '(?:' +
    ['ghp_', 'github_pat_', 'sk-'].join('|') +
    ')[A-Za-z0-9_-]{12,}|' +
    ['AKIA[0-9A-Z]{16}', 'AIza[0-9A-Za-z_-]{20,}'].join('|'),
);
const AUTH_RE = /Authorization\s*[:=]\s*["']?(?:Basic|Bearer)\s+[A-Za-z0-9+/._=-]{8,}/i;
const DEFAULT_CREDS_RE = new RegExp(['admin', 'admin'].join('/'));
const MACOS_USER_RE = new RegExp('/' + 'Users' + '/[A-Za-z0-9._-]+/');
const LINUX_HOME_RE = new RegExp('/' + 'home' + '/(?!bot(?:/|$))[A-Za-z0-9._-]+/', 'i');
const WIN_PATH_RE = new RegExp(
  '[A-Za-z]:(?:\\\\{1,2}|/)(?:' +
    ['Users', 'infra', 'workstreams', 'kooker'].join('|') +
    ')(?:\\\\{1,2}|/|\\b|$)',
  'i',
);
const RFC1918_RE =
  /\b(?:10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.(?:\d{1,3}\.)\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.(?:\d{1,3}\.)\d{1,3})\b/;
const INTERNAL_CODENAME_RE = new RegExp(
  [
    ['irwin', '_?s?_memory_bank'].join(''),
    ['bridge', 'to-mojojo'].join('/'),
    ['Mo', 'Jo', 'Jo'].join(''),
    ['\\bMo', 'Jo\\b'].join(''),
  ].join('|'),
  'i',
);

const PATTERNS = [
  ['private key material', PEM_RE],
  ['access-token or cloud key literal', TOKEN_RE],
  ['authorization credential literal', AUTH_RE],
  ['default admin credential literal', DEFAULT_CREDS_RE],
  ['macOS private user path', MACOS_USER_RE],
  ['non-generic Linux home path', LINUX_HOME_RE],
  ['private Windows workspace path', WIN_PATH_RE],
  ['RFC1918 private IPv4 address', RFC1918_RE],
  ['personal/internal codename reference', INTERNAL_CODENAME_RE],
];

const ALLOWED_EMAIL_DOMAINS = new Set([
  'example.com',
  'example.invalid',
  'users.noreply.github.com',
]);

function isAllowedEmailDomain(domain) {
  const d = domain.toLowerCase();
  if (ALLOWED_EMAIL_DOMAINS.has(d)) return true;
  if (d.endsWith('.example') || d.endsWith('.invalid')) return true;
  return false;
}

function isAllowedLocalHost(host) {
  const h = host.toLowerCase();
  if (h === 'localhost.localdomain' || h === 'env.local') return true;
  if (
    h === 'cluster.local' ||
    h === 'svc.cluster.local' ||
    h.endsWith('.svc.cluster.local') ||
    h.endsWith('.cluster.local')
  ) {
    return true;
  }
  return false;
}

function findDisallowedLocalDomains(text) {
  const hits = [];
  // Strip explicit ".env.local" filenames so standard Next.js/Vite dotenv names are allowed
  const cleaned = text.replace(/\.env\.local\b/gi, '');
  const localRe = /\b([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.local)\b/gi;
  for (const m of cleaned.matchAll(localRe)) {
    const host = m[1].toLowerCase();
    // Skip regex/glob descriptions like "*.local" or "example.localdomain"
    if (host.startsWith('*.')) continue;
    if (!isAllowedLocalHost(host)) {
      hits.push(host);
    }
  }
  return hits;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const forbiddenTerms = (process.env.FACTORY_FORBIDDEN_TERMS || '')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  const files = enumerateFiles(opts.root);
  const failures = [];
  let checkedCount = 0;

  for (const rel of files) {
    if (isExcluded(rel, opts.excludes)) continue;
    const full = path.join(opts.root, rel);
    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    const buf = fs.readFileSync(full);
    if (buf.includes(0)) continue;
    checkedCount++;
    const text = buf.toString('utf8');

    for (const term of forbiddenTerms) {
      if (text.toLowerCase().includes(term)) {
        failures.push(`${rel}: forbidden term '${term}'`);
      }
    }

    if (DETECTOR_FILES.has(rel)) continue;

    for (const [label, re] of PATTERNS) {
      if (re.test(text)) {
        failures.push(`${rel}: ${label}`);
      }
    }

    for (const m of text.matchAll(/[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})/gi)) {
      const domain = m[1].toLowerCase();
      if (!isAllowedEmailDomain(domain)) {
        failures.push(`${rel}: non-reserved email domain '@${domain}'`);
      }
    }

    const localHosts = findDisallowedLocalDomains(text);
    for (const lh of localHosts) {
      failures.push(`${rel}: non-reserved .local domain '${lh}'`);
    }
  }

  if (failures.length > 0) {
    console.error(`[public-safety] FAILED (${failures.length} finding(s)):`);
    for (const f of [...new Set(failures)]) {
      console.error(`  - ${f}`);
    }
    process.exit(1);
  }

  console.log(`[public-safety] PASS: ${checkedCount} file(s) checked`);
}

main();
