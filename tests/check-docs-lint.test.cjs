// tests/check-docs-lint.test.cjs
// Contract and behavioral tests for docs-lint.yml, docs-lint-self.yml,
// scripts/lint-docs.mjs, and scripts/public-safety.mjs.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const yaml = require(path.resolve(__dirname, 'node_modules/yaml'));

const REPO_ROOT = path.resolve(__dirname, '..');
const LINT_DOCS = path.join(REPO_ROOT, 'scripts/lint-docs.mjs');
const PUBLIC_SAFETY = path.join(REPO_ROOT, 'scripts/public-safety.mjs');

function withTempRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-lint-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function runScript(scriptPath, args = [], extraEnv = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CI: 'false',
      DOCS_LINT_REQUIRE_MERMAID: 'false',
      ...extraEnv,
    },
  });
}

// 1. Workflow contracts: docs-lint.yml & docs-lint-self.yml
{
  const wfRaw = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/docs-lint.yml'), 'utf8');
  const wf = yaml.parse(wfRaw);
  assert.ok(wf.on && wf.on.workflow_call, 'docs-lint.yml must trigger on workflow_call');
  assert.deepEqual(wf.permissions, {});
  assert.equal(wf.env.FORCE_JAVASCRIPT_ACTIONS_TO_NODE24, true);

  const inputs = wf.on.workflow_call.inputs;
  assert.equal(inputs['node-version'].default, '22');
  assert.equal(inputs['check-mermaid'].default, true);
  assert.equal(inputs['check-links'].default, true);
  assert.equal(inputs['check-indexes'].default, true);
  assert.equal(inputs['check-public-safety'].default, true);
  assert.equal(inputs['run-repo-validate'].default, false);
  assert.equal(inputs['exclude-paths'].default, '');
  assert.equal(inputs['workflows-ref'].default, '');

  const job = wf.jobs['docs-lint'];
  assert.deepEqual(job.permissions, { contents: 'read' });
  assert.equal(job['runs-on'], 'ubuntu-latest');

  const fetchStep = (job.steps || []).find(
    (step) => step && step.with && step.with.repository === 'duikindiesee/kooker-workflows',
  );
  assert.ok(fetchStep, 'docs-lint.yml must include kooker-workflows checkout step');
  assert.equal(
    fetchStep.with.ref,
    "${{ inputs.workflows-ref != '' && inputs.workflows-ref || 'devmain' }}",
    "docs-lint.yml checkout step must default to 'devmain'",
  );
  assert.ok(
    !/github\.workflow_sha/.test(fetchStep.with.ref) && !/github\.sha/.test(fetchStep.with.ref),
    'docs-lint.yml checkout step must never use github.workflow_sha or github.sha in with.ref',
  );

  assert.match(wfRaw, /mermaid@11\.17\.2 jsdom/);
  assert.match(wfRaw, /--no-save --no-package-lock --ignore-scripts/);
  assert.match(wfRaw, /rm -rf -- \.kooker-workflows-docs-lint/);
  assert.match(wfRaw, /if:\s*always\(\)/);
  assert.ok(!/[A-Za-z]:\\/.test(wfRaw), 'docs-lint.yml must not contain Windows private paths');

  const selfRaw = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/docs-lint-self.yml'), 'utf8');
  const selfWf = yaml.parse(selfRaw);
  assert.ok(selfWf.on.push && selfWf.on.pull_request !== undefined, 'docs-lint-self.yml must trigger on push & PR');
  assert.deepEqual(selfWf.permissions, {});
  assert.equal(selfWf.env.FORCE_JAVASCRIPT_ACTIONS_TO_NODE24, true);
  assert.deepEqual(selfWf.jobs['docs-lint'].permissions, { contents: 'read' });
  assert.equal(selfWf.jobs['docs-lint'].uses, './.github/workflows/docs-lint.yml');
  assert.equal(selfWf.jobs['docs-lint'].with['node-version'], '22');

  console.log('PASS docs-lint.yml & docs-lint-self.yml workflow contracts');
}

// 2. lint-docs.mjs positive fixture (links, GitHub slugs + duplicates, [Label] (Priority: P1), indexes)
withTempRepo((dir) => {
  writeFiles(dir, {
    'README.md': [
      '# Demo Repo',
      '',
      'Prose annotation [Auth] (Priority: P1) must not trigger link failure.',
      'Link to [Architecture](docs/arch.md#overview) and [Duplicate](docs/arch.md#section-1).',
      'Link to [Docs](docs/README.md).',
      '',
    ].join('\n'),
    'docs/README.md': [
      '# Docs',
      '- [Arch](arch.md)',
      '- [Specs](specs/README.md)',
      '',
    ].join('\n'),
    'docs/arch.md': [
      '# Overview',
      '',
      '## Section',
      'First.',
      '',
      '## Section',
      'Second.',
      '',
    ].join('\n'),
    'docs/specs/README.md': [
      '# Specs',
      '- [001](001-contract.md)',
      '',
    ].join('\n'),
    'docs/specs/001-contract.md': '# Contract 001\n',
  });

  const res = runScript(LINT_DOCS, ['--root', dir, '--no-mermaid']);
  assert.equal(res.status, 0, `Expected pass, got stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  console.log('PASS lint-docs.mjs positive links/anchors/indexes/prose-tag test');
});

// 3. lint-docs.mjs negative cases: broken link, missing anchor, forbidden paths, escape, missing indexes
withTempRepo((dir) => {
  const winAbs = ['C:', 'Users', 'alice', 'secret.md'].join('\\');
  const unixAbs = ['/', 'Users', '/', 'alice', '/secret.md'].join('');
  writeFiles(dir, {
    'README.md': [
      '# Broken Links',
      '[Missing](docs/does-not-exist.md)',
      '[BadAnchor](docs/ok.md#nope)',
      `[FileUri](${['file', ':///etc/passwd'].join('')})`,
      `[WinPath](${winAbs})`,
      `[UnixPath](${unixAbs})`,
      '[Escape](../../outside.md)',
      '',
    ].join('\n'),
    'docs/README.md': '# Docs\n',
    'docs/ok.md': '# Valid Heading\n',
    'docs/unlinked.md': '# Unlinked\n',
    'docs/specs/001-orphan.md': '# Orphan Spec\n',
  });

  const res = runScript(LINT_DOCS, ['--root', dir, '--no-mermaid']);
  assert.notEqual(res.status, 0, 'Expected lint-docs.mjs to fail on invalid links & missing indexes');
  const errOut = res.stderr;
  assert.match(errOut, /broken relative link target/);
  assert.match(errOut, /missing heading anchor '#nope'/);
  assert.match(errOut, /forbidden file:\/\/ URI/);
  assert.match(errOut, /forbidden Windows absolute path/);
  assert.match(errOut, /forbidden OS-absolute path/);
  assert.match(errOut, /escapes repository root/);
  assert.match(errOut, /docs\/specs\/README\.md: missing index file/);
  assert.match(errOut, /docs\/README\.md: missing link to 'docs\/unlinked\.md'/);
  console.log('PASS lint-docs.mjs negative link/anchor/URI/escape/index checks');
});

// 4. lint-docs.mjs --require-mermaid fails closed when mermaid/jsdom unavailable
withTempRepo((dir) => {
  writeFiles(dir, {
    'README.md': [
      '# Mermaid Required',
      '```mermaid',
      'flowchart LR',
      '  A --> B',
      '```',
      '',
    ].join('\n'),
  });

  const res = runScript(LINT_DOCS, ['--root', dir, '--require-mermaid'], {
    DOCS_LINT_NODE_MODULES: '',
    MERMAID_NODE_MODULES: '',
    NODE_PATH: '',
  });
  assert.notEqual(res.status, 0, 'Expected --require-mermaid to fail closed without mermaid/jsdom');
  assert.match(res.stderr, /Mermaid validation required/);
  console.log('PASS lint-docs.mjs --require-mermaid fail-closed check');
});

// 5. Optional Mermaid 11.17.2 + JSDOM parse/render positive & negative tests (when node_modules provided)
{
  const mermaidNodeModules = process.env.DOCS_LINT_NODE_MODULES || process.env.MERMAID_NODE_MODULES || '';
  if (mermaidNodeModules) {
    withTempRepo((dir) => {
      writeFiles(dir, {
        'README.md': [
          '# Valid Mermaid',
          '```mermaid',
          'sequenceDiagram',
          '  participant Caller',
          '  participant Service',
          '  Caller->>Service: GET /health',
          '```',
          '',
        ].join('\n'),
      });
      const ok = runScript(LINT_DOCS, ['--root', dir, '--require-mermaid', '--node-modules', mermaidNodeModules]);
      assert.equal(ok.status, 0, `Mermaid valid test failed: ${ok.stderr}`);
    });

    withTempRepo((dir) => {
      writeFiles(dir, {
        'README.md': [
          '# Invalid Mermaid',
          '```mermaid',
          'sequenceDiagram',
          '  participant Actor',
          '  Actor->>Service: broken; semicolon',
          '```',
          '',
        ].join('\n'),
      });
      const bad = runScript(LINT_DOCS, ['--root', dir, '--require-mermaid', '--node-modules', mermaidNodeModules]);
      assert.notEqual(bad.status, 0, 'Invalid Mermaid (participant Actor + semicolon) must fail');
      assert.match(bad.stderr, /Mermaid parse\/render failed/);
    });
    console.log('PASS lint-docs.mjs Mermaid 11.17.2 + JSDOM strict positive/negative checks');
  } else {
    console.log('SKIP live Mermaid fixture render test (DOCS_LINT_NODE_MODULES not set in unit environment)');
  }
}

// 6. public-safety.mjs positive & negative tests
withTempRepo((dir) => {
  writeFiles(dir, {
    'README.md': [
      '# Clean Repo',
      'Contact: dev@example.invalid and noreply@users.noreply.github.com.',
      'Internal k8s DNS: auth.svc.cluster.local and db.cluster.local.',
      'Local dotenv: .env.local and localhost.localdomain.',
      '',
    ].join('\n'),
  });
  const ok = runScript(PUBLIC_SAFETY, ['--root', dir]);
  assert.equal(ok.status, 0, `Expected clean public-safety pass, got: ${ok.stderr}`);
  console.log('PASS public-safety.mjs clean fixture & allowed cluster/dotenv hostnames');
});

withTempRepo((dir) => {
  const badIp1 = ['192', '168', '1', '50'].join('.');
  const badIp2 = ['10', '0', '2', '15'].join('.');
  const badIp3 = ['172', '16', '4', '9'].join('.');
  const badMac = ['/', 'Users', '/', 'devperson', '/repo'].join('');
  const badLin = ['/', 'home', '/', 'devperson', '/app'].join('');
  const badWin = ['C:', 'infra', 'trees', 'app'].join('\\');
  const badLocalEmail = ['bot', '@', 'kooker', '.local'].join('');
  const badLocalHost = ['api', 'internal', 'local'].join('.');
  const badToken = ['ghp', '_', '1234567890abcdef1234'].join('');
  const badPem = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');

  writeFiles(dir, {
    'bad.md': [
      `IPs: ${badIp1}, ${badIp2}, ${badIp3}`,
      `Paths: ${badMac} ${badLin} ${badWin}`,
      `Emails/hosts: ${badLocalEmail} ${badLocalHost}`,
      `Secrets: ${badToken} ${badPem}`,
      '',
    ].join('\n'),
  });

  const res = runScript(PUBLIC_SAFETY, ['--root', dir]);
  assert.notEqual(res.status, 0, 'Expected public-safety.mjs to fail on violations');
  const errOut = res.stderr;
  assert.match(errOut, /RFC1918 private IPv4 address/);
  assert.match(errOut, /macOS private user path/);
  assert.match(errOut, /non-generic Linux home path/);
  assert.match(errOut, /private Windows workspace path/);
  assert.match(errOut, /non-reserved email domain/);
  assert.match(errOut, /non-reserved \.local domain/);
  assert.match(errOut, /access-token or cloud key literal/);
  assert.match(errOut, /private key material/);
  console.log('PASS public-safety.mjs negative checks (IPs, paths, .local, emails, tokens, PEM)');
});

// 7. public-safety.mjs rejects JS/JSON-escaped double-backslash & forward-slash Windows paths
withTempRepo((dir) => {
  const escapedPaths = {
    'a.json': JSON.stringify({ p: ['C:', 'infra', 'trees', 'foo'].join('\\') }),
    'b.json': JSON.stringify({ p: ['D:', 'infra', 'bar'].join('\\') }),
    'c.json': JSON.stringify({ p: ['C:', 'workstreams', 'app'].join('\\') }),
    'd.json': JSON.stringify({ p: ['C:', 'kooker', 'repo'].join('\\') }),
    'e.json': JSON.stringify({ p: ['C:', 'Users', 'alice', 'secret'].join('\\') }),
    'f.json': JSON.stringify({ p: ['C:', 'kooker'].join('\\') }),
    'g.txt': ['C:', 'Users', 'alice', 'secret'].join('/'),
  };
  writeFiles(dir, escapedPaths);

  const res = runScript(PUBLIC_SAFETY, ['--root', dir]);
  assert.notEqual(res.status, 0, 'Expected public-safety.mjs to fail on escaped Windows paths');
  for (const file of Object.keys(escapedPaths)) {
    assert.match(
      res.stderr,
      new RegExp(`${file.replace('.', '\\.')}: private Windows workspace path`),
      `Expected ${file} to fail private Windows workspace path check`,
    );
  }
  console.log('PASS public-safety.mjs rejects JS/JSON-escaped double-backslash & forward-slash Windows paths');
});

withTempRepo((dir) => {
  writeFiles(dir, {
    'safe.json': JSON.stringify({
      program: ['C:', 'Program Files', 'nodejs'].join('\\'),
      infraWord: ['C:', 'infrastructure', 'docs'].join('\\'),
    }),
  });
  const ok = runScript(PUBLIC_SAFETY, ['--root', dir]);
  assert.equal(ok.status, 0, `Expected non-private Windows paths to pass, got: ${ok.stderr}`);
  console.log('PASS public-safety.mjs allows unrelated Windows path prefixes');
});

// 8. G13 & G14: Leading HTML comment indentation, multi-backtick slug, Mermaid frontmatter/init/destroy
withTempRepo((dir) => {
  writeFiles(dir, {
    'README.md': [
      '# Demo',
      '## Use ``<Route> `x` `` in App.jsx',
      'See [ok](#use-route-x-in-appjsx).',
      '',
    ].join('\n'),
    'docs/README.md': '# Docs\n',
  });
  const ok = runScript(LINT_DOCS, ['--root', dir, '--no-mermaid']);
  assert.equal(ok.status, 0, `Multi-backtick heading slug must pass: ${ok.stderr}`);
});

withTempRepo((dir) => {
  writeFiles(dir, {
    'README.md': '<!-- note --> [broken](missing.md)\n',
    'docs/README.md': '# Docs\n',
  });
  const badHtml = runScript(LINT_DOCS, ['--root', dir, '--no-mermaid']);
  assert.notEqual(badHtml.status, 0, 'Leading HTML comment must NOT hide broken link as 4-space code block');
  assert.match(badHtml.stderr, /broken relative link target/);
});

{
  const mermaidNodeModules = process.env.DOCS_LINT_NODE_MODULES || process.env.MERMAID_NODE_MODULES || '';
  if (mermaidNodeModules) {
    withTempRepo((dir) => {
      writeFiles(dir, {
        'README.md': [
          '# FM',
          '```mermaid',
          '---',
          'title: Flow',
          '---',
          'flowchart LR',
          '  A -- /api/v1 --> B',
          '```',
          '',
        ].join('\n'),
        'docs/README.md': '# Docs\n',
      });
      const badFm = runScript(LINT_DOCS, ['--root', dir, '--require-mermaid', '--node-modules', mermaidNodeModules]);
      assert.notEqual(badFm.status, 0, 'YAML frontmatter must not bypass Mermaid static semantics');
    });

    withTempRepo((dir) => {
      writeFiles(dir, {
        'README.md': [
          '# Init',
          '```mermaid',
          "%%{init: {'theme': 'default'}}%% flowchart LR",
          '  A -- /api/v1 --> B',
          '```',
          '',
        ].join('\n'),
        'docs/README.md': '# Docs\n',
      });
      const badInit = runScript(LINT_DOCS, ['--root', dir, '--require-mermaid', '--node-modules', mermaidNodeModules]);
      assert.notEqual(badInit.status, 0, 'Inline %%{init}%% must not bypass Mermaid static semantics');
    });
  }
}
