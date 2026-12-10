// tests/check-explicit-release-opt-in.test.cjs
// Verifies:
//   1. Backward compatibility for unmigrated external callers under default inputs
//   2. release-mode: 'explicit-declaration' performs 0 bumps, 0 PRs, 0 approvals,
//      0 merges, 0 tags/releases, and 0 direct Infra writes on ordinary main pushes
//   3. Immutable-input checkout verification, OCI label/digest verification,
//      kooker.release-declaration/v1 schema validation, and aggregate reconciler
//      dispatch (repository_dispatch & workflow_dispatch) against a local mock API
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { spawnSync, spawn } = require('node:child_process');

function spawnAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, opts);
    let stdout = '';
    let stderr = '';
    if (child.stdout) child.stdout.on('data', (d) => { stdout += d; });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}
const { pathToFileURL } = require('node:url');

const yaml = require(path.resolve(__dirname, 'node_modules/yaml'));
const { validateReleaseDeclaration, canonicalizeDeclaration } = require('../scripts/lib/release-declaration.js');
const { updateKustomizationFile } = require('../scripts/lib/kustomize-digest.js');
const { inspectRenderedDocumentsForTarget } = require('../scripts/lib/generalized-kustomize-digest.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const bashBin = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
const resolvedBash = fs.existsSync(bashBin) ? bashBin : 'bash';

function extractBashStep(workflowFile, stepName) {
  const raw = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows', workflowFile), 'utf8').replaceAll('\r\n', '\n');
  const wf = yaml.parse(raw);
  for (const job of Object.values(wf.jobs)) {
    if (!Array.isArray(job.steps)) continue;
    const step = job.steps.find((s) => s && s.name === stepName);
    if (step) return { wf, job, step };
  }
  throw new Error(`Step '${stepName}' not found in ${workflowFile}`);
}

async function evalIf(exprRaw, inputsObj) {
  const expressionsModule = await import(
    pathToFileURL(path.resolve(__dirname, 'node_modules/@actions/expressions/dist/index.js')).href
  );
  const { Lexer, Parser, Evaluator, data } = expressionsModule;
  const lexer = new Lexer(exprRaw.trim());
  const lexRes = lexer.lex();
  const parser = new Parser(lexRes.tokens, ['inputs'], []);
  const ast = parser.parse();
  const ctx = new data.Dictionary();
  const inputsDict = new data.Dictionary();
  for (const [k, v] of Object.entries(inputsObj)) {
    inputsDict.add(k, typeof v === 'boolean' ? new data.BooleanData(v) : new data.StringData(String(v)));
  }
  ctx.add('inputs', inputsDict);
  return new Evaluator(ast, ctx).evaluate().value;
}

function startMockGitHubServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: body ? JSON.parse(body) : null,
      });
      res.writeHead(204);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, requests });
    });
  });
}

async function main() {
  for (const wfName of [
    'node-version-bump.yml',
    'maven-version-bump.yml',
    'android-version-bump.yml',
    'auto-version.yml',
    'gitops-sync.yml',
  ]) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows', wfName), 'utf8');
    const wf = yaml.parse(raw);
    const inputs = wf.on.workflow_call.inputs;
    assert.ok(inputs['release-mode'], `${wfName}: missing release-mode input`);
    assert.equal(inputs['release-mode'].required, false, `${wfName}: release-mode must be optional`);
    assert.equal(inputs['release-mode'].type, 'string', `${wfName}: release-mode must be string`);
    assert.equal(inputs['release-mode'].default, 'legacy-auto-bump', `${wfName}: default must preserve legacy callers`);
  }

  {
    const gitopsWf = yaml.parse(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/gitops-sync.yml'), 'utf8'));
    const inputs = gitopsWf.on.workflow_call.inputs;
    for (const reqKey of ['image_name', 'new_tag', 'kustomize_path']) {
      assert.equal(inputs[reqKey].required, true, `gitops-sync.yml must preserve required input ${reqKey}`);
    }
    assert.equal(inputs.new_digest.default, '');
    assert.equal(inputs.target_branch.default, 'main');

    assert.equal(await evalIf(gitopsWf.jobs.sync.if, { 'release-mode': 'legacy-auto-bump' }), true);
    assert.equal(await evalIf(gitopsWf.jobs['dispatch-declaration'].if, { 'release-mode': 'legacy-auto-bump' }), false);

    assert.equal(await evalIf(gitopsWf.jobs.sync.if, { 'release-mode': 'explicit-declaration' }), false);
    assert.equal(await evalIf(gitopsWf.jobs['dispatch-declaration'].if, { 'release-mode': 'explicit-declaration' }), true);
    console.log('PASS unmigrated external caller defaults and job routing conditions');
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'explicit-release-test-'));
  try {
    {
      const { step } = extractBashStep('node-version-bump.yml', 'Detect bump type and write version to package.json');
      const nodeLegacyDir = path.join(tmpRoot, 'node-legacy');
      fs.mkdirSync(nodeLegacyDir, { recursive: true });
      fs.writeFileSync(path.join(nodeLegacyDir, 'package.json'), '{"name":"external-caller","version":"1.2.3"}\n', 'utf8');
      spawnSync('git', ['init', '-q'], { cwd: nodeLegacyDir });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: nodeLegacyDir });
      spawnSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: nodeLegacyDir });
      spawnSync('git', ['add', 'package.json'], { cwd: nodeLegacyDir });
      spawnSync('git', ['commit', '-qm', 'init'], { cwd: nodeLegacyDir });
      const headBeforeLegacy = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: nodeLegacyDir, encoding: 'utf8' }).stdout.trim();
      const outLegacy = path.join(tmpRoot, 'node-legacy-out.txt');
      fs.writeFileSync(outLegacy, '', 'utf8');
      const rLegacy = spawnSync(resolvedBash, ['-c', step.run], {
        cwd: nodeLegacyDir,
        env: { ...process.env, COMMIT_MSG: 'fix: external caller bugfix', GH_TOKEN: '', GITHUB_OUTPUT: outLegacy },
        encoding: 'utf8',
      });
      assert.equal(rLegacy.status, 0, rLegacy.stderr);
      const headAfterLegacy = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: nodeLegacyDir, encoding: 'utf8' }).stdout.trim();
      assert.notEqual(headAfterLegacy, headBeforeLegacy, 'Unmigrated external caller must keep legacy auto-bump commit');
      const outLegacyText = fs.readFileSync(outLegacy, 'utf8');
      assert.match(outLegacyText, /^new-version=1\.2\.4$/m);
      assert.match(outLegacyText, /^bumped=true$/m);

      const nodeOptInDir = path.join(tmpRoot, 'node-optin');
      fs.mkdirSync(nodeOptInDir, { recursive: true });
      fs.writeFileSync(path.join(nodeOptInDir, 'package.json'), '{"name":"migrated-app","version":"1.2.3"}\n', 'utf8');
      spawnSync('git', ['init', '-q'], { cwd: nodeOptInDir });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: nodeOptInDir });
      spawnSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: nodeOptInDir });
      spawnSync('git', ['add', 'package.json'], { cwd: nodeOptInDir });
      spawnSync('git', ['commit', '-qm', 'feat: ordinary main push'], { cwd: nodeOptInDir });
      const headBeforeOptIn = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: nodeOptInDir, encoding: 'utf8' }).stdout.trim();
      const outOptIn = path.join(tmpRoot, 'node-optin-out.txt');
      fs.writeFileSync(outOptIn, '', 'utf8');
      const rOptIn = spawnSync(resolvedBash, ['-c', step.run], {
        cwd: nodeOptInDir,
        env: {
          ...process.env,
          RELEASE_MODE: 'explicit-declaration',
          COMMIT_MSG: 'feat: ordinary main push',
          GH_TOKEN: '',
          GITHUB_OUTPUT: outOptIn,
        },
        encoding: 'utf8',
      });
      assert.equal(rOptIn.status, 0, rOptIn.stderr);
      const headAfterOptIn = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: nodeOptInDir, encoding: 'utf8' }).stdout.trim();
      assert.equal(headAfterOptIn, headBeforeOptIn, 'explicit-declaration must execute 0 bump commits');
      assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: nodeOptInDir, encoding: 'utf8' }).stdout.trim(), '');
      const outOptInText = fs.readFileSync(outOptIn, 'utf8');
      assert.match(outOptInText, /^new-version=1\.2\.3$/m);
      assert.match(outOptInText, /^bumped=false$/m);
      console.log('PASS node-version-bump.yml external-caller legacy default & explicit-declaration 0-bump proof');
    }

    {
      const binDir = path.join(tmpRoot, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const mvnMock = path.join(binDir, 'mvn');
      fs.writeFileSync(mvnMock, '#!/usr/bin/env bash\nif [[ "$*" == *"help:evaluate"* ]]; then echo "2.4.0"; exit 0; fi\necho "FORBIDDEN_MVN_SET" >&2\nexit 99\n', 'utf8');
      fs.chmodSync(mvnMock, 0o755);

      const { step: mavenStep } = extractBashStep('maven-version-bump.yml', 'Detect bump type and apply version');
      const mvnDir = path.join(tmpRoot, 'mvn-optin');
      fs.mkdirSync(mvnDir, { recursive: true });
      fs.writeFileSync(path.join(mvnDir, 'pom.xml'), '<project><version>2.4.0</version></project>\n', 'utf8');
      spawnSync('git', ['init', '-q'], { cwd: mvnDir });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: mvnDir });
      spawnSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: mvnDir });
      spawnSync('git', ['add', 'pom.xml'], { cwd: mvnDir });
      spawnSync('git', ['commit', '-qm', 'feat: ordinary main push'], { cwd: mvnDir });
      const mvnHeadBefore = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: mvnDir, encoding: 'utf8' }).stdout.trim();
      const mvnOut = path.join(tmpRoot, 'mvn-out.txt');
      fs.writeFileSync(mvnOut, '', 'utf8');
      const rMvn = spawnSync(resolvedBash, ['-c', mavenStep.run], {
        cwd: mvnDir,
        env: {
          ...process.env,
          PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
          RELEASE_MODE: 'explicit-declaration',
          COMMIT_MSG: 'feat: ordinary main push',
          GITHUB_ACTOR: 'bot',
          GITHUB_TOKEN: 't',
          GITHUB_OUTPUT: mvnOut,
        },
        encoding: 'utf8',
      });
      assert.equal(rMvn.status, 0, rMvn.stderr);
      assert.equal(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: mvnDir, encoding: 'utf8' }).stdout.trim(), mvnHeadBefore);
      assert.match(fs.readFileSync(mvnOut, 'utf8'), /^new-version=2\.4\.0$/m);
      assert.match(fs.readFileSync(mvnOut, 'utf8'), /^bumped=false$/m);

      const { step: androidStep } = extractBashStep('android-version-bump.yml', 'Detect bump type and apply version');
      const andDir = path.join(tmpRoot, 'and-optin');
      fs.mkdirSync(path.join(andDir, 'otto/app'), { recursive: true });
      fs.writeFileSync(path.join(andDir, 'otto/app/build.gradle'), "android {\n  defaultConfig {\n    versionCode 310\n    versionName '3.1.0'\n  }\n}\n", 'utf8');
      spawnSync('git', ['init', '-q'], { cwd: andDir });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: andDir });
      spawnSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: andDir });
      spawnSync('git', ['add', '.'], { cwd: andDir });
      spawnSync('git', ['commit', '-qm', 'feat: ordinary main push'], { cwd: andDir });
      const andHeadBefore = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: andDir, encoding: 'utf8' }).stdout.trim();
      const andOut = path.join(tmpRoot, 'and-out.txt');
      fs.writeFileSync(andOut, '', 'utf8');
      const rAnd = spawnSync(resolvedBash, ['-c', androidStep.run], {
        cwd: andDir,
        env: {
          ...process.env,
          APP_DIR: 'otto',
          RELEASE_MODE: 'explicit-declaration',
          COMMIT_MSG: 'feat: ordinary main push',
          GH_TOKEN: '',
          GITHUB_OUTPUT: andOut,
        },
        encoding: 'utf8',
      });
      assert.equal(rAnd.status, 0, rAnd.stderr);
      assert.equal(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: andDir, encoding: 'utf8' }).stdout.trim(), andHeadBefore);
      assert.match(fs.readFileSync(andOut, 'utf8'), /^new-version=3\.1\.0$/m);
      assert.match(fs.readFileSync(andOut, 'utf8'), /^new-version-code=310$/m);
      assert.match(fs.readFileSync(andOut, 'utf8'), /^bumped=false$/m);

      const { step: autoStep } = extractBashStep('auto-version.yml', 'Compute next version tag');
      const autoOut = path.join(tmpRoot, 'auto-out.txt');
      fs.writeFileSync(autoOut, '', 'utf8');
      const rAuto = spawnSync(resolvedBash, ['-c', autoStep.run], {
        cwd: andDir,
        env: { ...process.env, HAS_DB_CHANGES: 'false', RELEASE_MODE: 'explicit-declaration', GITHUB_OUTPUT: autoOut },
        encoding: 'utf8',
      });
      assert.equal(rAuto.status, 0, rAuto.stderr);
      assert.match(fs.readFileSync(autoOut, 'utf8'), /^tag=$/m);
      console.log('PASS maven/android/auto-version explicit-declaration 0-commit/0-tag proof');
    }

    {
      const chkDir = path.join(tmpRoot, 'checkout-guard');
      fs.mkdirSync(chkDir, { recursive: true });
      fs.writeFileSync(path.join(chkDir, 'app.txt'), 'v1\n', 'utf8');
      spawnSync('git', ['init', '-q'], { cwd: chkDir });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: chkDir });
      spawnSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: chkDir });
      spawnSync('git', ['add', 'app.txt'], { cwd: chkDir });
      spawnSync('git', ['commit', '-qm', 'c1'], { cwd: chkDir });
      const headSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: chkDir, encoding: 'utf8' }).stdout.trim();
      const scriptPath = path.join(REPO_ROOT, 'scripts/verify-source-checkout.sh');

      const okRes = spawnSync(resolvedBash, [scriptPath], {
        cwd: chkDir,
        env: { ...process.env, EXPECTED_SOURCE_SHA: headSha },
        encoding: 'utf8',
      });
      assert.equal(okRes.status, 0, okRes.stderr);

      const badShaRes = spawnSync(resolvedBash, [scriptPath], {
        cwd: chkDir,
        env: { ...process.env, EXPECTED_SOURCE_SHA: '0'.repeat(40) },
        encoding: 'utf8',
      });
      assert.notEqual(badShaRes.status, 0, 'Mismatched source_sha must fail closed');

      fs.writeFileSync(path.join(chkDir, 'dirty.txt'), 'oops\n', 'utf8');
      const dirtyRes = spawnSync(resolvedBash, [scriptPath], {
        cwd: chkDir,
        env: { ...process.env, EXPECTED_SOURCE_SHA: headSha },
        encoding: 'utf8',
      });
      assert.notEqual(dirtyRes.status, 0, 'Dirty checkout must fail closed');
      console.log('PASS verify-source-checkout.sh positive & negative controls');
    }

    const { server, port, requests } = await startMockGitHubServer();
    try {
      const srcSha = 'a'.repeat(40);
      const wfSha = 'b'.repeat(40);
      const manifestDigest = `sha256:${'1'.repeat(64)}`;
      const platformDigests = { 'linux/amd64': manifestDigest };
      const baseEnv = {
        ...process.env,
        GH_TOKEN: 'synthetic-token',
        GITHUB_API_URL: `http://127.0.0.1:${port}`,
        CALLER_REPO: 'duikindiesee/kooker-web',
        ENVIRONMENT: 'kooker1-develop',
        APP_NAME: 'kooker-web',
        IMAGE_NAME: 'ghcr.io/duikindiesee/kooker-web',
        NEW_TAG: '2.5.0',
        NEW_DIGEST: manifestDigest,
        SOURCE_SHA: srcSha,
        KUSTOMIZE_PATH: 'manifests/overlays/develop/kooker-web',
        TARGET_BRANCH: 'main',
        RUN_ID: '987654321',
        WORKFLOW_REF: `duikindiesee/kooker-workflows/.github/workflows/gitops-sync.yml@${wfSha}`,
        WORKFLOW_SHA: wfSha,
        GITHUB_SERVER_URL: 'https://github.com',
        VERIFIED_MANIFEST_DIGEST: manifestDigest,
        VERIFIED_PLATFORM_DIGESTS: JSON.stringify(platformDigests),
        VERIFIED_OCI_REVISION: srcSha,
        VERIFIED_OCI_VERSION: '2.5.0',
        REQUIRED_CHECKS_PASSED: 'true',
        SKIPPED_REQUIRED_CHECKS: '[]',
        DEPENDENCIES_JSON: '[]',
      };

      const dispatchOut = path.join(tmpRoot, 'dispatch-out.txt');
      fs.writeFileSync(dispatchOut, '', 'utf8');
      const rDispatch = await spawnAsync(process.execPath, [path.join(REPO_ROOT, 'scripts/dispatch-release-declaration.mjs')], {
        env: { ...baseEnv, DISPATCH_MODE: 'repository_dispatch', GITHUB_OUTPUT: dispatchOut },
        encoding: 'utf8',
      });
      assert.equal(rDispatch.status, 0, rDispatch.stderr);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, 'POST');
      assert.equal(requests[0].url, '/repos/duikindiesee/kooker-infra/dispatches');
      assert.equal(requests[0].body.event_type, 'kooker-release-declaration');
      assert.equal(requests[0].body.client_payload.schema_version, 'kooker.release-declaration/v1');
      assert.ok(Object.keys(requests[0].body.client_payload).length <= 10, 'client_payload must stay <= 10 top-level keys');
      validateReleaseDeclaration(requests[0].body.client_payload.declaration);

      const dispOutText = fs.readFileSync(dispatchOut, 'utf8');
      assert.match(dispOutText, /^dispatched=true$/m);
      assert.match(dispOutText, /^declaration_sha256=[a-f0-9]{64}$/m);

      const rWfDispatch = await spawnAsync(process.execPath, [path.join(REPO_ROOT, 'scripts/dispatch-release-declaration.mjs')], {
        env: { ...baseEnv, DISPATCH_MODE: 'workflow_dispatch' },
        encoding: 'utf8',
      });
      assert.equal(rWfDispatch.status, 0, rWfDispatch.stderr);
      assert.equal(requests.length, 2);
      assert.equal(requests[1].url, '/repos/duikindiesee/kooker-infra/actions/workflows/aggregate-kooker1-release.yml/dispatches');
      assert.equal(requests[1].body.ref, 'main');
      const wfDecl = JSON.parse(requests[1].body.inputs.declaration_json);
      assert.equal(
        canonicalizeDeclaration(wfDecl).sha256,
        canonicalizeDeclaration(requests[0].body.client_payload.declaration).sha256
      );

      for (const [label, overrides] of [
        ['skipped required check', { SKIPPED_REQUIRED_CHECKS: '["e2e-browser"]' }],
        ['failed required check', { REQUIRED_CHECKS_PASSED: 'false' }],
        ['mismatched oci revision', { VERIFIED_OCI_REVISION: 'c'.repeat(40) }],
        ['mismatched oci version', { VERIFIED_OCI_VERSION: '9.9.9' }],
        ['environment/path mismatch', { ENVIRONMENT: 'kooker2-devmain' }],
        ['non-loopback http api', { GITHUB_API_URL: 'http://api.example.invalid' }],
      ]) {
        const neg = await spawnAsync(process.execPath, [path.join(REPO_ROOT, 'scripts/dispatch-release-declaration.mjs')], {
          env: { ...baseEnv, ...overrides },
          encoding: 'utf8',
        });
        assert.notEqual(neg.status, 0, `Negative control '${label}' must fail closed`);
      }
      assert.equal(requests.length, 2, 'Failed negative controls must send 0 HTTP dispatches');
      console.log('PASS kooker.release-declaration/v1 schema, repository_dispatch, workflow_dispatch & negative controls');
    } finally {
      server.close();
    }

    {
      const kDir = path.join(tmpRoot, 'k-gen');
      fs.mkdirSync(kDir, { recursive: true });
      const kFile = path.join(kDir, 'kustomization.yaml');
      fs.writeFileSync(kFile, 'resources:\n  - deployment.yaml\nimages:\n  - name: ghcr.io/duikindiesee/kooker-web\n    newName: ghcr.io/duikindiesee/kooker-web\n    newTag: 2.4.0\n', 'utf8');
      const webDigest = `sha256:${'5'.repeat(64)}`;
      updateKustomizationFile(kFile, 'ghcr.io/duikindiesee/kooker-web', webDigest);
      const updated = yaml.parse(fs.readFileSync(kFile, 'utf8'));
      assert.equal(updated.images[0].digest, webDigest);
      assert.equal('newTag' in updated.images[0], false);

      const rendered = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: kooker-web
  namespace: kooker
spec:
  template:
    spec:
      containers:
        - name: kooker-web
          image: ghcr.io/duikindiesee/kooker-web@${webDigest}
`;
      const res = inspectRenderedDocumentsForTarget(rendered, 'ghcr.io/duikindiesee/kooker-web', webDigest, null, {
        deploymentName: 'kooker-web',
        containerName: 'kooker-web',
        namespace: 'kooker',
      });
      assert.equal(res.matchingDeploymentFound, true);
      assert.equal(res.matchingContainerCount, 1);
      console.log('PASS generalized kustomize-digest targetMeta support');
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});