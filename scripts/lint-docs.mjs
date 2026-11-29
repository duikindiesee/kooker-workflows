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
    requireMermaid: envBool(process.env.DOCS_LINT_REQUIRE_MERMAID ?? process.env.REQUIRE_MERMAID ?? process.env.CI, false),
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

function collectRepoFilesCaseExact(root, excludes) {
  const allFiles = [];
  const mdFiles = [];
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
      } else if (entry.isFile()) {
        allFiles.push({ full, rel });
        if (entry.name.toLowerCase().endsWith('.md')) {
          mdFiles.push(full);
        }
      }
    }
  }
  walk(root);
  return { allFiles, mdFiles };
}

/**
 * Separates fenced code blocks from Markdown text while keeping 1-based line numbers intact.
 */
function stripHtmlCommentsOutsideCode(line, inComment) {
  const s = String(line || '');
  let out = '';
  let i = 0;
  let active = inComment;
  while (i < s.length) {
    if (active) {
      const closeIdx = s.indexOf('-->', i);
      if (closeIdx === -1) return { cleaned: out, inComment: true };
      if (/\S/.test(out)) out += ' ';
      i = closeIdx + 3;
      active = false;
      continue;
    }
    if (s[i] === '\\' && i + 1 < s.length) {
      out += s.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (s[i] === '`') {
      let ticks = 0;
      while (i + ticks < s.length && s[i + ticks] === '`') ticks++;
      let j = i + ticks;
      let closeStart = -1;
      while (j < s.length) {
        if (s[j] === '`') {
          let runLen = 0;
          while (j + runLen < s.length && s[j + runLen] === '`') runLen++;
          if (runLen === ticks) { closeStart = j; break; }
          j += runLen;
        } else { j++; }
      }
      if (closeStart !== -1) { out += s.slice(i, closeStart + ticks); i = closeStart + ticks; }
      else { out += s.slice(i, i + ticks); i += ticks; }
      continue;
    }
    if (s.startsWith('<!--', i)) {
      const closeIdx = s.indexOf('-->', i + 4);
      if (closeIdx === -1) return { cleaned: out, inComment: true };
      if (/\S/.test(out)) out += ' ';
      i = closeIdx + 3;
      continue;
    }
    out += s[i];
    i++;
  }
  return { cleaned: out, inComment: false };
}

function parseMarkdownStructure(content) {
  const lines = content.split(/\r?\n/);
  const mermaidBlocks = [];
  const nonFenceLines = [];

  let activeFence = null;
  let inHtmlComment = false;
  let prevWasBlankOrStart = true;
  let inIndentedCode = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!activeFence) {
      if (!inHtmlComment) {
        const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
        if (openMatch) {
          const marker = openMatch[1];
          const info = openMatch[2].trim();
          if (marker[0] === '`' && info.includes('`')) {
            nonFenceLines.push(line);
            prevWasBlankOrStart = false;
            continue;
          }
          inIndentedCode = false;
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
      }
      const cRes = stripHtmlCommentsOutsideCode(line, inHtmlComment);
      inHtmlComment = cRes.inComment;
      const cleaned = cRes.cleaned;
      if (!cleaned.trim()) {
        nonFenceLines.push('');
        prevWasBlankOrStart = true;
        continue;
      }
      const isIndented = /^(?: {4}|\t)/.test(line);
      const isNestedList = /^(?: {4}|\t)+(?:[-*+]|\d+[.)])\s+/.test(line);
      if (isIndented && !isNestedList && (prevWasBlankOrStart || inIndentedCode)) {
        inIndentedCode = true;
        prevWasBlankOrStart = false;
        nonFenceLines.push('');
        continue;
      }
      inIndentedCode = false;
      prevWasBlankOrStart = false;
      nonFenceLines.push(cleaned);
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
        prevWasBlankOrStart = true;
      } else {
        activeFence.body.push(line);
      }
      nonFenceLines.push('');
    }
  }

  if (activeFence && activeFence.info === 'mermaid') {
    mermaidBlocks.push({
      startLine: activeFence.startLine,
      code: activeFence.body.join('\n'),
    });
  }

  return { mermaidBlocks, nonFenceLines };
}

function tokenizeCodeSpansForSlug(str, codeSpans) {
  const s = String(str || "");
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\\" && i + 1 < s.length) { out += s.slice(i, i + 2); i += 2; continue; }
    if (s[i] === "`") {
      let openLen = 0;
      while (i + openLen < s.length && s[i + openLen] === "`") openLen += 1;
      let j = i + openLen;
      let closeStart = -1;
      while (j < s.length) {
        if (s[j] === "`") {
          let runLen = 0;
          while (j + runLen < s.length && s[j + runLen] === "`") runLen += 1;
          if (runLen === openLen) { closeStart = j; break; }
          j += runLen;
        } else { j += 1; }
      }
      if (closeStart !== -1) {
        const inner = s.slice(i + openLen, closeStart).trim();
        const token = `\u0000CODE${codeSpans.length}\u0000`;
        codeSpans.push(inner);
        out += token;
        i = closeStart + openLen;
      } else { out += s.slice(i, i + openLen); i += openLen; }
      continue;
    }
    out += s[i];
    i += 1;
  }
  return out;
}

function githubSlugify(rawHeading) {
  const codeSpans = [];
  let text = String(rawHeading || '').replace(/\s+#+\s*$/, '');
  text = tokenizeCodeSpansForSlug(text, codeSpans);
  text = text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .replace(/~~/g, '')
    .replace(/\*/g, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1')
    .replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeSpans[Number(idx)] ?? '')
    .trim()
    .toLowerCase();

  text = text.replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '');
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
    if (line[i] === '\\' && i + 1 < line.length) {
      out += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (line[i] === '`') {
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === '`') ticks++;
      let j = i + ticks;
      let closeStart = -1;
      while (j < line.length) {
        if (line[j] === '`') {
          let runLen = 0;
          while (j + runLen < line.length && line[j + runLen] === '`') runLen++;
          if (runLen === ticks) { closeStart = j; break; }
          j += runLen;
        } else { j++; }
      }
      if (closeStart !== -1) {
        out += line.slice(i, closeStart + ticks).replace(/[^\n]/g, ' ');
        i = closeStart + ticks;
        continue;
      }
      out += line.slice(i, i + ticks);
      i += ticks;
      continue;
    }
    out += line[i];
    i++;
  }
  return out;
}

function parseRefTarget(rawInside) {
  const s = String(rawInside || '').trim();
  if (!s) return '';
  if (s.startsWith('<')) {
    const closeIdx = s.indexOf('>');
    if (closeIdx !== -1) return s.slice(1, closeIdx).trim();
  }
  const titleMatch = s.match(/^(\S+?)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?$/);
  return titleMatch ? titleMatch[1] : s;
}

function findMatchingBracket(str, openIdx) {
  let depth = 1;
  let j = openIdx + 1;
  while (j < str.length && depth > 0) {
    if (str[j] === '\\') { j += 2; continue; }
    if (str[j] === '[') depth++;
    else if (str[j] === ']') depth--;
    j++;
  }
  return depth === 0 ? j - 1 : -1;
}

function extractMarkdownLinks(nonFenceLines) {
  const links = [];
  const refDefs = new Map();
  const refCandidates = [];

  for (let lineIdx = 0; lineIdx < nonFenceLines.length; lineIdx++) {
    const rawLine = nonFenceLines[lineIdx];
    const lineNum = lineIdx + 1;

    const refDefMatch = rawLine.match(/^ {0,3}\[([^\]]+)\]:\s*(.+)$/);
    if (refDefMatch) {
      const key = refDefMatch[1].trim().toLowerCase().replace(/\s+/g, ' ');
      const target = parseRefTarget(refDefMatch[2]);
      if (key && target && !refDefs.has(key)) refDefs.set(key, target);
      continue;
    }

    const line = stripInlineCode(rawLine);
    let i = 0;
    while (i < line.length) {
      if (line[i] === '\\') { i += 2; continue; }
      if (line[i] !== '[') { i++; continue; }
      const closeBracket = findMatchingBracket(line, i);
      if (closeBracket === -1) { i++; continue; }

      if (line[closeBracket + 1] === '(') {
        let p = closeBracket + 2;
        while (p < line.length && /\s/.test(line[p])) p++;
        let rawTarget = '';
        if (line[p] === '<') {
          const endAngle = line.indexOf('>', p + 1);
          if (endAngle === -1) { i = closeBracket + 2; continue; }
          rawTarget = line.slice(p + 1, endAngle).trim();
          const closeParen = line.indexOf(')', endAngle + 1);
          if (closeParen === -1) { i = closeBracket + 2; continue; }
          i = closeParen + 1;
        } else {
          let parenDepth = 1;
          let k = p;
          while (k < line.length && parenDepth > 0) {
            if (line[k] === '\\') { k += 2; continue; }
            if (line[k] === '(') parenDepth++;
            else if (line[k] === ')') parenDepth--;
            k++;
          }
          if (parenDepth !== 0) { i = closeBracket + 2; continue; }
          const inner = line.slice(p, k - 1).trim();
          const titleMatch = inner.match(/^(\S+?)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?$/);
          rawTarget = titleMatch ? titleMatch[1] : inner;
          i = k;
        }
        if (rawTarget) links.push({ line: lineNum, target: rawTarget });
        continue;
      }

      if (line[closeBracket + 1] === '[') {
        const close2 = findMatchingBracket(line, closeBracket + 1);
        if (close2 !== -1) {
          const textPart = rawLine.slice(i + 1, closeBracket);
          const refPart = rawLine.slice(closeBracket + 2, close2);
          const key = (refPart || textPart).trim().toLowerCase().replace(/\s+/g, ' ');
          if (key) refCandidates.push({ line: lineNum, key });
          i = close2 + 1;
          continue;
        }
      } else if (line[closeBracket + 1] !== ':') {
        const key = rawLine.slice(i + 1, closeBracket).trim().toLowerCase().replace(/\s+/g, ' ');
        if (key) refCandidates.push({ line: lineNum, key });
      }
      i = closeBracket + 1;
    }

    for (const m of line.matchAll(/<a\b[^>]*?(?<![A-Za-z0-9_-])href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
      const target = String(m[1] !== undefined ? m[1] : (m[2] ?? '')).trim();
      if (target) links.push({ line: lineNum, target });
    }
    for (const m of line.matchAll(/<img\b[^>]*?(?<![A-Za-z0-9_-])src\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
      const target = String(m[1] !== undefined ? m[1] : (m[2] ?? '')).trim();
      if (target) links.push({ line: lineNum, target });
    }
  }

  for (const cand of refCandidates) {
    if (!refDefs.has(cand.key)) continue;
    const target = refDefs.get(cand.key);
    if (target) links.push({ line: cand.line, target });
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

function stripFrontmatterAndInitDirectives(code) {
  const lines = String(code || "").split(/\r?\n/);
  const result = [];
  let i = 0;
  while (i < lines.length && !lines[i].trim()) { result.push(""); i += 1; }
  if (i < lines.length && lines[i].trim() === "---") {
    let closeIdx = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j].trim() === "---") { closeIdx = j; break; }
    }
    if (closeIdx !== -1) {
      while (i <= closeIdx) { result.push(""); i += 1; }
    }
  }
  let inInitBlock = false;
  for (; i < lines.length; i += 1) {
    let line = lines[i];
    if (inInitBlock) {
      const closeIdx = line.indexOf("}%%");
      if (closeIdx === -1) { result.push(""); continue; }
      line = line.slice(closeIdx + 3);
      inInitBlock = false;
    }
    line = line.replace(/%%\{[\s\S]*?\}%%/g, "");
    const openIdx = line.indexOf("%%{");
    if (openIdx !== -1) { line = line.slice(0, openIdx); inInitBlock = true; }
    result.push(line);
  }
  return result;
}

function checkMermaidStaticSemantics(block) {
  const issues = [];
  const rawLines = stripFrontmatterAndInitDirectives(block.code);
  let firstLine = '';
  for (const raw of rawLines) {
    const t = raw.trim();
    if (!t || t.startsWith('%%')) continue;
    firstLine = t.split(/[\s(]+/)[0];
    break;
  }
  if (firstLine === 'sequenceDiagram') {
    for (let i = 0; i < rawLines.length; i++) {
      const l = rawLines[i];
      if (!l.trim() || l.trim().startsWith('%%')) continue;
      if (
        /^\s*(?:actor|participant)\s+Actor(?:\s+as\b|\s*$)/i.test(l) ||
        /^\s*(?:activate|deactivate|destroy|create\s+(?:actor|participant))\s+Actor\b/i.test(l) ||
        /(?:^|\b)Actor\s*(?:<<-->>|-->>|->>\+|->>-|->>|-->|->|--x|-x|--\)|-\))/i.test(l) ||
        /(?:<<-->>|-->>|->>\+|->>-|->>|-->|->|--x|-x|--\)|-\))\s*Actor\b/i.test(l)
      ) {
        issues.push(`${block.rel}:${block.startLine + i + 1}: Reserved keyword "Actor" in sequenceDiagram`);
      }
      const noEntities = l.replace(/%%.*$/, '').replace(/#[0-9]+;|#x[0-9a-fA-F]+;|&[A-Za-z0-9]+;/g, '');
      if (noEntities.includes(';')) {
        issues.push(`${block.rel}:${block.startLine + i + 1}: Raw unescaped ";" in sequenceDiagram`);
      }
    }
  } else if (firstLine === 'flowchart' || firstLine === 'flowchart-v2' || firstLine === 'graph') {
    const pipeRe = /(?:<<-->>|<-->|<--|o--o|x--x|--o|--x|-\.->|-\.-|-->|---|==>|===|~~~)\s*\|(\s*"[^"\n]*"\s*|[^|\n]+)\|/g;
    const inlineRe = /(?:^|\s)(?:--\s+(.+?)\s+(?:-->|---|--o|--x)|-\.\s+(.+?)\s+\.-+>?|==\s+(.+?)\s+==+>?)(?=\s|$|[A-Za-z0-9_"\[\(\{|])/g;
    for (let i = 0; i < rawLines.length; i++) {
      const l = rawLines[i];
      if (!l.trim() || l.trim().startsWith('%%')) continue;
      for (const m of l.matchAll(pipeRe)) {
        const lbl = m[1].trim();
        if (!(lbl.startsWith('"') && lbl.endsWith('"') && lbl.length >= 2) && /[{}():\/]/.test(lbl)) {
          issues.push(`${block.rel}:${block.startLine + i + 1}: Unquoted flowchart edge label |${lbl}|`);
        }
      }
      for (const m of l.matchAll(inlineRe)) {
        const lbl = (m[1] || m[2] || m[3] || '').trim();
        if (!(lbl.startsWith('"') && lbl.endsWith('"') && lbl.length >= 2) && /[{}():\/]/.test(lbl)) {
          issues.push(`${block.rel}:${block.startLine + i + 1}: Unquoted flowchart inline label "${lbl}"`);
        }
      }
    }
  }
  return issues;
}

function pathExistsCaseExactOnDisk(root, targetPath) {
  const rel = toPosixRel(root, targetPath).replace(/\/+$/, '');
  if (!rel) return fs.existsSync(root) ? { exists: true, isDir: true, isFile: false } : { exists: false, isDir: false, isFile: false };
  if (rel.startsWith('..') || path.isAbsolute(rel)) return { exists: false, isDir: false, isFile: false };
  const parts = rel.split('/');
  let cur = root;
  for (const part of parts) {
    let entries;
    try {
      entries = fs.readdirSync(cur);
    } catch {
      return { exists: false, isDir: false, isFile: false };
    }
    if (!entries.includes(part)) return { exists: false, isDir: false, isFile: false };
    cur = path.join(cur, part);
  }
  try {
    const st = fs.statSync(cur);
    return { exists: true, isDir: st.isDirectory(), isFile: st.isFile() };
  } catch {
    return { exists: false, isDir: false, isFile: false };
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { allFiles, mdFiles } = collectRepoFilesCaseExact(opts.root, opts.excludes);
  const exactRelList = allFiles.map((f) => f.rel);
  const exactRelSet = new Set(exactRelList);

  const parsedFilesByRel = new Map();
  const mermaidQueue = [];
  const errors = [];

  for (const file of mdFiles) {
    const rel = toPosixRel(opts.root, file);
    const content = fs.readFileSync(file, 'utf8');
    const { mermaidBlocks, nonFenceLines } = parseMarkdownStructure(content);
    const headings = extractHeadingSlugs(nonFenceLines);
    const links = extractMarkdownLinks(nonFenceLines);

    parsedFilesByRel.set(rel, { file, rel, headings, links });
    for (const block of mermaidBlocks) {
      mermaidQueue.push({ rel, startLine: block.startLine, code: block.code });
    }
  }

  let mermaidChecked = 0;
  if (opts.checkMermaid && mermaidQueue.length > 0) {
    for (const block of mermaidQueue) {
      errors.push(...checkMermaidStaticSemantics(block));
    }
    const runner = await loadMermaidRunner(opts.root, opts.nodeModules);
    if (!runner.available) {
      if (opts.requireMermaid) {
        errors.push(`Mermaid validation required because --require-mermaid / CI is enabled, but ${runner.reason}`);
      } else {
        console.warn(`[lint-docs] WARN: Skipping ${mermaidQueue.length} Mermaid diagram(s) (${runner.reason})`);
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

  let linksChecked = 0;
  const resolvedLinksByFile = new Map();

  for (const info of parsedFilesByRel.values()) {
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

      const { targetPath, anchor, escapesRoot } = resolveLinkTarget(opts.root, info.file, target);
      if (escapesRoot) {
        if (opts.checkLinks) {
          errors.push(`${info.rel}:${link.line}: relative link escapes repository root: '${target}'`);
        }
        continue;
      }

      const targetRelRaw = toPosixRel(opts.root, targetPath).replace(/\/+$/, '');
      const diskInfo = pathExistsCaseExactOnDisk(opts.root, targetPath);
      const isExactFile = diskInfo.exists && diskInfo.isFile;
      const isExactDir = diskInfo.exists && diskInfo.isDir;
      const dirReadmeRel = targetRelRaw ? `${targetRelRaw}/README.md` : 'README.md';
      const hasDirReadme = isExactDir && pathExistsCaseExactOnDisk(opts.root, path.join(targetPath, 'README.md')).isFile;

      if (targetRelRaw) resolvedSet.add(targetRelRaw);
      if (hasDirReadme) resolvedSet.add(dirReadmeRel);

      if (!opts.checkLinks) continue;

      if (!isExactFile && !isExactDir) {
        errors.push(`${info.rel}:${link.line}: broken relative link target '${target}' (missing '${targetRelRaw}')`);
        continue;
      }

      if (anchor) {
        let anchorTargetRel = targetRelRaw;
        if (!isExactFile && isExactDir) {
          if (hasDirReadme) {
            anchorTargetRel = dirReadmeRel;
          } else {
            errors.push(`${info.rel}:${link.line}: anchor '#${anchor}' targets directory '${targetRelRaw}' without README.md`);
            continue;
          }
        }
        const targetInfo = parsedFilesByRel.get(anchorTargetRel);
        if (targetInfo) {
          let decodedAnchor = anchor;
          try {
            decodedAnchor = decodeURIComponent(anchor);
          } catch {
            decodedAnchor = anchor;
          }
          if (!targetInfo.headings.has(decodedAnchor.toLowerCase())) {
            errors.push(`${info.rel}:${link.line}: missing heading anchor '#${anchor}' in '${targetInfo.rel}'`);
          }
        }
      }
    }
  }

  if (opts.checkIndexes) {
    const docsFiles = [...parsedFilesByRel.values()]
      .map((f) => f.rel)
      .filter((rel) => rel.startsWith('docs/'));
    const specsMdFiles = docsFiles.filter(
      (rel) =>
        (rel.startsWith('docs/specs/') && rel !== 'docs/specs/README.md') ||
        /^docs\/\d{3}-.*\.md$/i.test(rel),
    );
    const openApiSpecYamls = exactRelList.filter((rel) => /^specs\/v1\/.*\.ya?ml$/i.test(rel));
    const specsFiles = [...new Set([...specsMdFiles, ...openApiSpecYamls])];

    let specsAllCovered = false;
    if (specsFiles.length > 0) {
      const specsReadmeLinks = resolvedLinksByFile.get('docs/specs/README.md');
      if (!specsReadmeLinks) {
        errors.push('docs/specs/README.md: missing index file required when specs exist');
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
        const specsSet = new Set(specsMdFiles);
        for (const df of docsFiles) {
          if (df === 'docs/README.md') continue;
          if (specsSet.has(df) && specsReadmeLinkedInDocs && specsAllCovered) continue;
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
