#!/usr/bin/env node
/**
 * scripts/lint-docs.mjs
 *
 * Standalone zero-dependency documentation linter for:
 *  1. Mermaid 11.17.2 + JSDOM strict parse & render across all Markdown files
 *  2. Relative Markdown links, GitHub heading anchors (#slug), and forbidden OS/file URIs
 *  3. Index completeness in docs/README.md and docs/specs/README.md
 *
 * Never resolves repository root relative to import.meta.url (callers may copy this
 * script into $RUNNER_TEMP). Uses --root / DOCS_LINT_ROOT / process.cwd().
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

function parseArgs(argv) {
  const opts = {
    root: process.env.DOCS_LINT_ROOT || process.cwd(),
    nodeModules: process.env.DOCS_LINT_NODE_MODULES || process.env.MERMAID_NODE_MODULES || '',
    checkMermaid: envBool(process.env.CHECK_MERMAID ?? process.env.DOCS_LINT_MERMAID, true),
    checkLinks: envBool(process.env.CHECK_LINKS ?? process.env.DOCS_LINT_LINKS, true),
    checkIndexes: envBool(process.env.CHECK_INDEXES ?? process.env.DOCS_LINT_INDEXES, true),
    requireMermaid: envBool(process.env.DOCS_LINT_REQUIRE_MERMAID ?? process.env.CI, false),
    excludeRaw: process.env.EXCLUDE_PATHS || process.env.DOCS_LINT_EXCLUDE || '',
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root' && i + 1 < argv.length) {
      opts.root = argv[++i];
    } else if (arg.startsWith('--root=')) {
      opts.root = arg.slice('--root='.length);
    } else if (arg === '--node-modules' && i + 1 < argv.length) {
      opts.nodeModules = argv[++i];
    } else if (arg.startsWith('--node-modules=')) {
      opts.nodeModules = arg.slice('--node-modules='.length);
    } else if (arg === '--no-mermaid') {
      opts.checkMermaid = false;
    } else if (arg === '--no-links') {
      opts.checkLinks = false;
    } else if (arg === '--no-indexes') {
      opts.checkIndexes = false;
    } else if (arg === '--require-mermaid') {
      opts.requireMermaid = true;
    } else if (arg === '--exclude' && i + 1 < argv.length) {
      opts.excludeRaw = argv[++i];
    } else if (arg.startsWith('--exclude=')) {
      opts.excludeRaw = arg.slice('--exclude='.length);
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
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

function envBool(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const norm = String(val).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(norm)) return true;
  if (['false', '0', 'no', 'off'].includes(norm)) return false;
  return fallback;
}

function printHelp() {
  console.log(
    [
      'Usage: node scripts/lint-docs.mjs [options]',
      '  --root <dir>           Repository root (default: DOCS_LINT_ROOT or cwd)',
      '  --node-modules <dir>   Path to node_modules with mermaid & jsdom',
      '  --no-mermaid           Skip Mermaid parse/render checks',
      '  --no-links             Skip relative link & anchor checks',
      '  --no-indexes           Skip docs/README.md & docs/specs/README.md index checks',
      '  --require-mermaid      Fail if mermaid/jsdom cannot be resolved',
      '  --exclude <list>       Comma-separated relative paths/prefixes to skip',
    ].join('\n'),
  );
}

function toPosixRel(root, fullPath) {
  return path.relative(root, fullPath).replaceAll('\\', '/');
}

function isExcluded(relPosix, excludes) {
  for (const ex of excludes) {
    if (relPosix === ex || relPosix.startsWith(`${ex}/`)) {
      return true;
    }
  }
  return false;
}

function collectMarkdownFiles(root, excludes) {
  const results = [];
  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      const rel = toPosixRel(root, full);
      if (isExcluded(rel, excludes)) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        results.push(full);
      }
    }
  }
  walk(root);
  return results;
}

/**
 * Separates fenced code blocks from Markdown text while keeping 1-based line numbers intact.
 */
function parseMarkdownStructure(content) {
  const lines = content.split(/\r?\n/);
  const mermaidBlocks = [];
  const nonFenceLines = [];

  let activeFence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!activeFence) {
      const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2].trim();
        if (marker[0] === '`' && info.includes('`')) {
          nonFenceLines.push(line);
          continue;
        }
        activeFence = {
          char: marker[0],
          len: marker.length,
          info: info.split(/\s+/)[0].toLowerCase(),
          startLine: i + 1,
          body: [],
        };
        nonFenceLines.push('');
        continue;
      }
      nonFenceLines.push(line);
    } else {
      const closeRe = new RegExp(`^ {0,3}${activeFence.char}{${activeFence.len},}\\s*$`);
      if (closeRe.test(line)) {
        if (activeFence.info === 'mermaid') {
          mermaidBlocks.push({
            startLine: activeFence.startLine,
            code: activeFence.body.join('\n'),
          });
        }
        activeFence = null;
      } else {
        activeFence.body.push(line);
      }
      nonFenceLines.push('');
    }
  }

  return { mermaidBlocks, nonFenceLines };
}

/**
 * Computes GitHub-compatible heading slugs with duplicate -1/-2 suffixing.
 */
function githubSlugify(rawHeading) {
  let text = rawHeading
    .replace(/\s+#+\s*$/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/`+/g, '')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .replace(/~~/g, '')
    .replace(/\*/g, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1')
    .trim()
    .toLowerCase();

  // Keep Unicode letters, numbers, spaces, underscores, and hyphens; drop punctuation
  text = text.replace(/[^\p{L}\p{N}\s_-]/gu, '');
  text = text.replace(/ /g, '-');
  return text;
}

function extractHeadingSlugs(nonFenceLines) {
  const slugs = new Set();
  const counts = new Map();

  function addSlug(raw) {
    const base = githubSlugify(raw);
    if (!base) return;
    if (!counts.has(base)) {
      counts.set(base, 1);
      slugs.add(base);
    } else {
      let n = counts.get(base);
      let candidate = `${base}-${n}`;
      while (slugs.has(candidate)) {
        n += 1;
        candidate = `${base}-${n}`;
      }
      counts.set(base, n + 1);
      slugs.add(candidate);
    }
  }

  for (let i = 0; i < nonFenceLines.length; i++) {
    const line = nonFenceLines[i];
    const atx = line.match(/^ {0,3}#{1,6}\s+(.+?)\s*$/);
    if (atx) {
      addSlug(atx[1]);
      continue;
    }

    // Setext heading: non-empty plain text line followed by === or ---
    if (i > 0 && /^ {0,3}(=+|-+)\s*$/.test(line)) {
      const prev = nonFenceLines[i - 1].trim();
      if (
        prev &&
        !/^#{1,6}\s/.test(prev) &&
        !/^ {0,3}(?:[-*_])\s*(?:[-*_]\s*){2,}$/.test(prev) &&
        !/^[>*+-]\s/.test(prev) &&
        !/^\|/.test(prev) &&
        !(i === 1 && prev === '---')
      ) {
        addSlug(prev);
      }
    }

    // Explicit HTML anchor ids/names
    for (const m of line.matchAll(/\b(?:id|name)\s*=\s*["']([^"']+)["']/gi)) {
      slugs.add(m[1].toLowerCase());
    }
  }

  return slugs;
}

/**
 * Strips inline code spans (`...`, ``...``) while preserving length/structure cleanly.
 */
function stripInlineCode(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === '`') ticks++;
      const closeIdx = line.indexOf('`'.repeat(ticks), i + ticks);
      if (closeIdx !== -1) {
        out += ' '.repeat(closeIdx + ticks - i);
        i = closeIdx + ticks;
        continue;
      }
    }
    out += line[i];
    i++;
  }
  return out;
}

/**
 * Extracts inline Markdown links `[text](target)` and `![alt](target)`.
 * Strictly requires `](` with no whitespace between `]` and `(` so prose like
 * `[Label] (Priority: P1)` is never treated as a link.
 */
function extractMarkdownLinks(nonFenceLines) {
  const links = [];

  for (let lineIdx = 0; lineIdx < nonFenceLines.length; lineIdx++) {
    const line = stripInlineCode(nonFenceLines[lineIdx]);
    let i = 0;
    while (i < line.length) {
      const openBracket = line.indexOf('[', i);
      if (openBracket === -1) break;
      if (openBracket > 0 && line[openBracket - 1] === '\\') {
        i = openBracket + 1;
        continue;
      }

      // Find matching closing bracket, supporting 1 level of nested brackets
      let depth = 1;
      let j = openBracket + 1;
      while (j < line.length && depth > 0) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === '[') depth++;
        else if (line[j] === ']') depth--;
        j++;
      }
      if (depth !== 0) {
        i = openBracket + 1;
        continue;
      }
      const closeBracket = j - 1;

      // Require immediate `(` after `]`
      if (line[closeBracket + 1] !== '(') {
        i = closeBracket + 1;
        continue;
      }

      // Parse target inside (...) with balanced parentheses
      let p = closeBracket + 2;
      while (p < line.length && /\s/.test(line[p])) p++;

      let rawTarget = '';
      if (line[p] === '<') {
        const endAngle = line.indexOf('>', p + 1);
        if (endAngle === -1) {
          i = closeBracket + 2;
          continue;
        }
        rawTarget = line.slice(p + 1, endAngle).trim();
        const closeParen = line.indexOf(')', endAngle + 1);
        if (closeParen === -1) {
          i = closeBracket + 2;
          continue;
        }
        i = closeParen + 1;
      } else {
        let parenDepth = 1;
        let k = p;
        while (k < line.length && parenDepth > 0) {
          if (line[k] === '\\') {
            k += 2;
            continue;
          }
          if (line[k] === '(') parenDepth++;
          else if (line[k] === ')') parenDepth--;
          k++;
        }
        if (parenDepth !== 0) {
          i = closeBracket + 2;
          continue;
        }
        const inner = line.slice(p, k - 1).trim();
        // Strip optional title: target "title" or target 'title'
        const titleMatch = inner.match(/^(\S+?)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?$/);
        rawTarget = titleMatch ? titleMatch[1] : inner;
        i = k;
      }

      if (rawTarget) {
        links.push({ line: lineIdx + 1, target: rawTarget });
      }
    }
  }

  return links;
}

function isExternalOrIgnoredTarget(target) {
  return /^(?:https?:|mailto:|tel:|data:)/i.test(target);
}

function isForbiddenUriOrOsPath(target) {
  if (/^file:/i.test(target)) return 'forbidden file:// URI';
  if (/^[A-Za-z]:[\\/]/.test(target) || /^[A-Za-z]:/.test(target)) return 'forbidden Windows absolute path';
  if (/^\\\\/.test(target)) return 'forbidden UNC path';
  if (/^\/(?:Users|home|tmp|var|etc|opt|root|private|mnt|cygdrive)(?:\/|$)/i.test(target)) {
    return 'forbidden OS-absolute path';
  }
  return null;
}

function resolveLinkTarget(root, currentFile, rawTarget) {
  const hashIdx = rawTarget.indexOf('#');
  const beforeHash = hashIdx === -1 ? rawTarget : rawTarget.slice(0, hashIdx);
  const anchor = hashIdx === -1 ? '' : rawTarget.slice(hashIdx + 1);
  const queryIdx = beforeHash.indexOf('?');
  const filePartRaw = queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx);
  let filePart = filePartRaw;
  try {
    filePart = decodeURIComponent(filePartRaw);
  } catch {
    filePart = filePartRaw;
  }

  if (!filePart) {
    return { targetPath: currentFile, anchor, escapesRoot: false };
  }

  const resolved = filePart.startsWith('/')
    ? path.resolve(root, filePart.slice(1))
    : path.resolve(path.dirname(currentFile), filePart);
  const relToRoot = path.relative(root, resolved);
  const escapesRoot = relToRoot.startsWith('..') || path.isAbsolute(relToRoot);

  return { targetPath: resolved, anchor, escapesRoot };
}

async function loadMermaidRunner(repoRoot, explicitNodeModules) {
  const req = createRequire(import.meta.url);
  const nodePathEntries = process.env.NODE_PATH
    ? process.env.NODE_PATH.split(path.delimiter).filter(Boolean)
    : [];

  const searchPaths = [
    explicitNodeModules,
    process.env.DOCS_LINT_NODE_MODULES,
    process.env.MERMAID_NODE_MODULES,
    ...nodePathEntries,
    path.join(repoRoot, 'node_modules'),
  ].filter(Boolean);

  let mermaidPkgPath;
  let jsdomEntry;
  try {
    mermaidPkgPath = req.resolve('mermaid/package.json', { paths: searchPaths });
    jsdomEntry = req.resolve('jsdom', { paths: searchPaths });
  } catch (err) {
    return { available: false, reason: err.message };
  }

  const mermaidEntry = path.join(path.dirname(mermaidPkgPath), 'dist', 'mermaid.core.mjs');
  if (!fs.existsSync(mermaidEntry)) {
    return { available: false, reason: `Missing ${mermaidEntry}` };
  }

  const jsdomMod = await import(pathToFileURL(jsdomEntry).href);
  const JSDOM = jsdomMod.JSDOM || jsdomMod.default?.JSDOM;
  if (!JSDOM) {
    return { available: false, reason: 'Could not locate JSDOM constructor' };
  }

  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    pretendToBeVisual: true,
  });

  // Expose DOM globals BEFORE importing mermaid so DOMPurify initializes cleanly.
  // Never overwrite globalThis.navigator unconditionally (read-only getter in Node 24).
  const globalsToBind = [
    'window',
    'document',
    'DOMParser',
    'XMLSerializer',
    'Element',
    'HTMLElement',
    'SVGElement',
    'DocumentFragment',
    'Node',
    'getComputedStyle',
    'CSSStyleSheet',
  ];
  for (const key of globalsToBind) {
    if (dom.window[key] !== undefined) {
      globalThis[key] = dom.window[key];
    }
  }

  if (dom.window.SVGElement && dom.window.SVGElement.prototype) {
    if (typeof dom.window.SVGElement.prototype.getBBox !== 'function') {
      dom.window.SVGElement.prototype.getBBox = function getBBox() {
        return { x: 0, y: 0, width: 100, height: 24 };
      };
    }
    if (typeof dom.window.SVGElement.prototype.getComputedTextLength !== 'function') {
      dom.window.SVGElement.prototype.getComputedTextLength = function getComputedTextLength() {
        return (this.textContent || '').length * 8;
      };
    }
  }

  const { default: mermaid } = await import(pathToFileURL(mermaidEntry).href);
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });

  return {
    available: true,
    async validateBlock(id, code) {
      await mermaid.parse(code);
      const rendered = await mermaid.render(id, code);
      if (!rendered || typeof rendered.svg !== 'string' || !rendered.svg.includes('<svg')) {
        throw new Error('mermaid.render() returned invalid or empty SVG output');
      }
      if (dom.window.document?.body) {
        dom.window.document.body.innerHTML = '';
      }
    },
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const mdFiles = collectMarkdownFiles(opts.root, opts.excludes);

  const errors = [];
  const parsedFiles = new Map();
  const mermaidQueue = [];

  for (const file of mdFiles) {
    const rel = toPosixRel(opts.root, file);
    const content = fs.readFileSync(file, 'utf8');
    const { mermaidBlocks, nonFenceLines } = parseMarkdownStructure(content);
    const headings = extractHeadingSlugs(nonFenceLines);
    const links = extractMarkdownLinks(nonFenceLines);

    parsedFiles.set(file, { rel, headings, links });
    for (const block of mermaidBlocks) {
      mermaidQueue.push({ file, rel, startLine: block.startLine, code: block.code });
    }
  }

  // 1. Mermaid 11.17.2 + JSDOM strict parse & render
  let mermaidChecked = 0;
  if (opts.checkMermaid && mermaidQueue.length > 0) {
    const runner = await loadMermaidRunner(opts.root, opts.nodeModules);
    if (!runner.available) {
      if (opts.requireMermaid) {
        errors.push(
          `Mermaid validation required but mermaid/jsdom could not be loaded (${runner.reason}). Pass --node-modules or set DOCS_LINT_NODE_MODULES.`,
        );
      } else {
        console.warn(
          `[lint-docs] WARN: skipping ${mermaidQueue.length} Mermaid block(s) — mermaid/jsdom not found (${runner.reason})`,
        );
      }
    } else {
      for (let i = 0; i < mermaidQueue.length; i++) {
        const block = mermaidQueue[i];
        try {
          await runner.validateBlock(`lint-docs-mmd-${i}`, block.code);
          mermaidChecked++;
        } catch (err) {
          const msg = err && err.message ? err.message.split('\n')[0] : String(err);
          errors.push(`${block.rel}:${block.startLine}: Mermaid parse/render failed: ${msg}`);
        }
      }
    }
  }

  // 2. Relative links & GitHub heading anchors
  let linksChecked = 0;
  const resolvedLinksByFile = new Map();

  for (const [file, info] of parsedFiles.entries()) {
    const resolvedSet = new Set();
    resolvedLinksByFile.set(info.rel, resolvedSet);

    for (const link of info.links) {
      const target = link.target;
      if (isExternalOrIgnoredTarget(target)) continue;
      linksChecked++;

      if (opts.checkLinks) {
        const forbiddenReason = isForbiddenUriOrOsPath(target);
        if (forbiddenReason) {
          errors.push(`${info.rel}:${link.line}: ${forbiddenReason} in link target '${target}'`);
          continue;
        }
      }

      const { targetPath, anchor, escapesRoot } = resolveLinkTarget(opts.root, file, target);
      if (escapesRoot) {
        if (opts.checkLinks) {
          errors.push(`${info.rel}:${link.line}: relative link escapes repository root: '${target}'`);
        }
        continue;
      }

      const targetRel = toPosixRel(opts.root, targetPath);
      resolvedSet.add(targetRel);

      if (!opts.checkLinks) continue;

      if (!fs.existsSync(targetPath)) {
        errors.push(`${info.rel}:${link.line}: broken relative link target '${target}' (missing '${targetRel}')`);
        continue;
      }

      const stat = fs.statSync(targetPath);
      if (anchor) {
        let anchorTargetFile = targetPath;
        if (stat.isDirectory()) {
          const dirReadme = path.join(targetPath, 'README.md');
          if (fs.existsSync(dirReadme)) {
            anchorTargetFile = dirReadme;
          } else {
            errors.push(`${info.rel}:${link.line}: anchor '#${anchor}' targets directory '${targetRel}' without README.md`);
            continue;
          }
        }
        const targetInfo = parsedFiles.get(anchorTargetFile);
        if (targetInfo) {
          let decodedAnchor = anchor;
          try {
            decodedAnchor = decodeURIComponent(anchor);
          } catch {
            decodedAnchor = anchor;
          }
          if (!targetInfo.headings.has(decodedAnchor.toLowerCase())) {
            errors.push(
              `${info.rel}:${link.line}: missing heading anchor '#${anchor}' in '${targetInfo.rel}'`,
            );
          }
        }
      }
    }
  }

  // 3. Index completeness (docs/README.md and docs/specs/README.md)
  if (opts.checkIndexes) {
    const docsFiles = [...parsedFiles.values()]
      .map((f) => f.rel)
      .filter((rel) => rel.startsWith('docs/'));
    const specsFiles = docsFiles.filter(
      (rel) => rel.startsWith('docs/specs/') && rel !== 'docs/specs/README.md',
    );

    let specsAllCovered = false;
    if (specsFiles.length > 0) {
      const specsReadmeLinks = resolvedLinksByFile.get('docs/specs/README.md');
      if (!specsReadmeLinks) {
        errors.push('docs/specs/README.md: missing index file required when docs/specs/*.md exists');
      } else {
        specsAllCovered = true;
        for (const sf of specsFiles) {
          if (!specsReadmeLinks.has(sf)) {
            errors.push(`docs/specs/README.md: missing link to '${sf}'`);
            specsAllCovered = false;
          }
        }
      }
    }

    if (docsFiles.length > 0) {
      const docsReadmeLinks = resolvedLinksByFile.get('docs/README.md');
      if (!docsReadmeLinks) {
        errors.push('docs/README.md: missing documentation index file');
      } else {
        const specsReadmeLinkedInDocs = docsReadmeLinks.has('docs/specs/README.md');
        for (const df of docsFiles) {
          if (df === 'docs/README.md') continue;
          if (
            df.startsWith('docs/specs/') &&
            df !== 'docs/specs/README.md' &&
            specsReadmeLinkedInDocs &&
            specsAllCovered
          ) {
            continue;
          }
          if (!docsReadmeLinks.has(df)) {
            errors.push(`docs/README.md: missing link to '${df}'`);
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    console.error(`[lint-docs] FAILED (${errors.length} error(s)):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `[lint-docs] PASS: ${mdFiles.length} markdown file(s), ${mermaidChecked}/${mermaidQueue.length} mermaid block(s) rendered, ${linksChecked} link(s) checked`,
  );
}

main().catch((err) => {
  console.error(`[lint-docs] FATAL: ${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
