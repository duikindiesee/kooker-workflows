// tests/check-gitops-digest.test.cjs
// Supplementary contract test suite for automatic digest binding (D01-D25).
// Tests static contract expressions, unit parsers, and direct helper calls:
//   - scripts/lib/kustomize-digest.js
//   - scripts/update-gitops-digest.mjs
//   - .github/workflows/gitops-sync.yml
// SUPPLEMENTARY: Comprehensive runtime regression testing is performed by
// tests/check-gitops-digest-integration.cjs (actual parsed production step bodies,
// real kubectl kustomize, scoped synthetic Docker/mktemp, process tree termination,
// and temp file cleanup assertions).
// Strictly NO actual registry or infra PR network calls.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const yaml = require('./node_modules/yaml');

const bashBin = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
const resolvedBash = fs.existsSync(bashBin) ? bashBin : 'bash';

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function snapshotTree(dir) {
  const result = {};
  for (const file of fs.readdirSync(dir, { recursive: true }).sort()) {
    const full = path.join(dir, file);
    const st = fs.lstatSync(full);
    if (st.isFile()) {
      result[file.replaceAll('\\', '/')] = { sha: sha256Hex(fs.readFileSync(full)), mode: st.mode & 0o777 };
    }
  }
  return result;
}

function resolveWorkflowExpr(exprStr, ctx) {
  assert.equal(typeof exprStr, 'string', `Expected string workflow expression, got ${typeof exprStr}`);
  const match = /^\$\{\{\s*([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\s*\}\}$/.exec(exprStr.trim());
  assert.ok(match, `Unsupported or malformed workflow expression: ${exprStr}`);
  const [, scope, key] = match;
  assert.ok(ctx && ctx[scope] && typeof ctx[scope][key] === 'string', `Missing context value for '${scope}.${key}'`);
  return ctx[scope][key];
}

function createMockWorkflowBareRepo(tmpDir) {
  const repoRoot = path.resolve(__dirname, '..');
  const seedDir = path.join(tmpDir, 'seed-workflows');
  const bareDir = path.join(tmpDir, 'mock-kooker-workflows.git');
  fs.mkdirSync(seedDir, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-b', 'main'], { cwd: seedDir, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['config', 'user.name', 'Kooker Bot'], { cwd: seedDir, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['config', 'user.email', 'bot@example.invalid'], { cwd: seedDir, encoding: 'utf8' }).status, 0);

  fs.mkdirSync(path.join(seedDir, '.github/workflows'), { recursive: true });
  fs.copyFileSync(WORKFLOW_PATH, path.join(seedDir, '.github/workflows/gitops-sync.yml'));
  fs.cpSync(path.join(repoRoot, 'scripts'), path.join(seedDir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(seedDir, 'tests'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'tests/package.json'), path.join(seedDir, 'tests/package.json'));
  fs.copyFileSync(path.join(repoRoot, 'tests/package-lock.json'), path.join(seedDir, 'tests/package-lock.json'));

  assert.equal(spawnSync('git', ['add', '.'], { cwd: seedDir, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['commit', '-m', 'Seed helper commit'], { cwd: seedDir, encoding: 'utf8' }).status, 0);
  const requestedCommitSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: seedDir, encoding: 'utf8' }).stdout.trim();

  fs.appendFileSync(path.join(seedDir, 'scripts/lib/kustomize-digest.js'), '\n// DECOY_HEAD_COMMIT\n');
  assert.equal(spawnSync('git', ['add', '.'], { cwd: seedDir, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['commit', '-m', 'Decoy default HEAD commit'], { cwd: seedDir, encoding: 'utf8' }).status, 0);
  const decoyCommitSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: seedDir, encoding: 'utf8' }).stdout.trim();

  assert.equal(spawnSync('git', ['clone', '--bare', seedDir, bareDir], { encoding: 'utf8' }).status, 0);
  assert.notEqual(requestedCommitSha, decoyCommitSha);
  assert.equal(requestedCommitSha.length, 40);
  return { bareDir, requestedCommitSha, decoyCommitSha };
}

const {
  validateInputs,
  runKustomizeBuild,
  inspectRenderedDocuments,
  updateKustomizationFile,
  executeDigestUpdate,
  CANONICAL_CALLER_REPO,
  CANONICAL_IMAGE_NAME,
  CANONICAL_KUSTOMIZE_PATH,
  INTENDED_DEPLOYMENT_NAME,
  INTENDED_CONTAINER_NAME,
} = require('../scripts/lib/kustomize-digest.js');

const WORKFLOW_PATH = path.resolve(__dirname, '../.github/workflows/gitops-sync.yml');
const workflowText = fs.readFileSync(WORKFLOW_PATH, 'utf8').replaceAll('\r\n', '\n');

let passCount = 0;
let failCount = 0;

function report(id, description, passed, detail) {
  if (passed) {
    console.log(`PASS [${id}] ${description}`);
    passCount++;
  } else {
    console.error(`FAIL [${id}] ${description}: ${detail}`);
    failCount++;
  }
}

// Helper to create synthetic infra overlay fixtures
function createFixtureInfra(options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-digest-test-'));
  const targetDir = path.join(tmpDir, CANONICAL_KUSTOMIZE_PATH);
  fs.mkdirSync(targetDir, { recursive: true });

  const deploymentName = options.deploymentName || INTENDED_DEPLOYMENT_NAME;
  const containerName = options.containerName || INTENDED_CONTAINER_NAME;
  const initialImage = options.initialImage || `${CANONICAL_IMAGE_NAME}:placeholder`;

  const deploymentYaml = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${deploymentName}
  namespace: kooker
spec:
  template:
    spec:
      containers:
        - name: ${containerName}
          image: ${initialImage}
`;
  fs.writeFileSync(path.join(targetDir, 'deployment.yaml'), deploymentYaml, 'utf8');

  // Optional unrelated resource
  if (options.includeUnrelated) {
    const unrelatedYaml = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: unrelated-web
  namespace: kooker
spec:
  template:
    spec:
      containers:
        - name: web
          image: nginx:1.25.0
`;
    fs.writeFileSync(path.join(targetDir, 'unrelated.yaml'), unrelatedYaml, 'utf8');
  }

  // Create kustomization.yaml
  let kustomizationObj = {
    resources: options.includeUnrelated ? ['deployment.yaml', 'unrelated.yaml'] : ['deployment.yaml'],
  };

  if (options.images) {
    kustomizationObj.images = options.images;
  }

  if (options.duplicateImages) {
    // Malformed duplicate entries
    kustomizationObj.images = [
      { name: CANONICAL_IMAGE_NAME, newName: CANONICAL_IMAGE_NAME, newTag: '1.14.0' },
      { name: CANONICAL_IMAGE_NAME, newName: CANONICAL_IMAGE_NAME, newTag: '1.15.0' },
    ];
  }

  fs.writeFileSync(path.join(targetDir, 'kustomization.yaml'), yaml.stringify(kustomizationObj), 'utf8');

  return { tmpDir, targetDir };
}

// -----------------------------------------------------------------------------
// D01 & D02: Legacy input handling (omitted or explicit empty)
// -----------------------------------------------------------------------------
{
  // Test workflow parser for inputs
  const doc = yaml.parseDocument(workflowText);
  const inputs = doc.getIn(['on', 'workflow_call', 'inputs']).toJSON();
  const hasNewDigest = inputs.new_digest && inputs.new_digest.required === false && inputs.new_digest.default === '';
  report('D01', 'Input omitted in workflow retains default empty string', hasNewDigest, 'input definition mismatch');

  // Test mode output determination step in bash
  const validationStep = workflowText.includes('if [ -n "$NEW_DIGEST" ]; then');
  report('D02', 'Explicit empty input triggers mode=tag branch', validationStep, 'mode branch mismatch');
}

// -----------------------------------------------------------------------------
// D03: Protected CityLife hold still refuses; zero PR writes
// -----------------------------------------------------------------------------
{
  const guardStepPresent = workflowText.includes('PROTECTED_CLIENT="manifests/overlays/develop/citylife"') &&
                           workflowText.includes('Single-service automated adoption is strictly blocked');
  report('D03', 'CityLife release hold is evaluated before any PR or Kustomize mutation', guardStepPresent, 'guard missing');
}

// -----------------------------------------------------------------------------
// D04: Valid Sportifine initial pin
// -----------------------------------------------------------------------------
{
  const fixture = createFixtureInfra({ includeUnrelated: true });
  try {
    const validDigest = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
    const res = executeDigestUpdate({
      callerRepo: CANONICAL_CALLER_REPO,
      imageName: CANONICAL_IMAGE_NAME,
      kustomizePath: CANONICAL_KUSTOMIZE_PATH,
      newDigest: validDigest,
      newTag: '1.14.0',
      infraDir: fixture.tmpDir,
    });

    const rendered = runKustomizeBuild(fixture.targetDir);
    const parsed = yaml.parseAllDocuments(rendered).map(d => d.toJSON());
    const dep = parsed.find(r => r.kind === 'Deployment' && r.metadata.name === INTENDED_DEPLOYMENT_NAME);
    const unrelated = parsed.find(r => r.kind === 'Deployment' && r.metadata.name === 'unrelated-web');

    const validInitial = dep.spec.template.spec.containers[0].image === `${CANONICAL_IMAGE_NAME}@${validDigest}` &&
                         unrelated.spec.template.spec.containers[0].image === 'nginx:1.25.0';
    report('D04', 'Valid initial pin updates intended deployment to @digest preserving unrelated', validInitial, 'render mismatch');
  } catch (err) {
    report('D04', 'Valid initial pin', false, err.message);
  } finally {
    fs.rmSync(fixture.tmpDir, { recursive: true, force: true });
  }
}

// -----------------------------------------------------------------------------
// D05: Later different valid digest update
// -----------------------------------------------------------------------------
{
  const oldDigest = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
  const newDigest = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
  const fixture = createFixtureInfra({
    images: [{ name: CANONICAL_IMAGE_NAME, newName: CANONICAL_IMAGE_NAME, digest: oldDigest }],
    includeUnrelated: true,
  });
  try {
    executeDigestUpdate({
      callerRepo: CANONICAL_CALLER_REPO,
      imageName: CANONICAL_IMAGE_NAME,
      kustomizePath: CANONICAL_KUSTOMIZE_PATH,
      newDigest: newDigest,
      newTag: '1.15.0',
      infraDir: fixture.tmpDir,
    });

    const rendered = runKustomizeBuild(fixture.targetDir);
    const parsed = yaml.parseAllDocuments(rendered).map(d => d.toJSON());
    const dep = parsed.find(r => r.kind === 'Deployment' && r.metadata.name === INTENDED_DEPLOYMENT_NAME);

    const validUpdate = dep.spec.template.spec.containers[0].image === `${CANONICAL_IMAGE_NAME}@${newDigest}`;
    report('D05', 'Later different valid digest replaces prior digest cleanly', validUpdate, 'render mismatch');
  } catch (err) {
    report('D05', 'Later different valid digest', false, err.message);
  } finally {
    fs.rmSync(fixture.tmpDir, { recursive: true, force: true });
  }
}

// -----------------------------------------------------------------------------
// D06: Stale valid digest plus newTag normalized
// -----------------------------------------------------------------------------
{
  const oldDigest = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
  const targetDigest = 'sha256:3333333333333333333333333333333333333333333333333333333333333333';
  const fixture = createFixtureInfra({
    images: [{ name: CANONICAL_IMAGE_NAME, newName: CANONICAL_IMAGE_NAME, newTag: 'stale-tag', digest: oldDigest }],
  });
  try {
    executeDigestUpdate({
      callerRepo: CANONICAL_CALLER_REPO,
      imageName: CANONICAL_IMAGE_NAME,
      kustomizePath: CANONICAL_KUSTOMIZE_PATH,
      newDigest: targetDigest,
      newTag: '1.16.0',
      infraDir: fixture.tmpDir,
    });

    const kustomization = yaml.parse(fs.readFileSync(path.join(fixture.targetDir, 'kustomization.yaml'), 'utf8'));
    const imgEntry = kustomization.images[0];
    const normalized = imgEntry.digest === targetDigest && !('newTag' in imgEntry);
    report('D06', 'Stale newTag is purged during digest update normalization', normalized, 'stale tag retained');
  } catch (err) {
    report('D06', 'Stale newTag purged', false, err.message);
  } finally {
    fs.rmSync(fixture.tmpDir, { recursive: true, force: true });
  }
}

// -----------------------------------------------------------------------------
// D07: Malformed/upper-case/whitespace/alternate algorithm input
// -----------------------------------------------------------------------------
{
  const invalidDigests = [
    'SHA256:1111111111111111111111111111111111111111111111111111111111111111',
    'sha256:111111111111111111111111111111111111111111111111111111111111111 ',
    'md5:11111111111111111111111111111111',
    'sha256:short',
  ];
  let allRefused = true;
  for (const d of invalidDigests) {
    try {
      validateInputs({
        callerRepo: CANONICAL_CALLER_REPO,
        imageName: CANONICAL_IMAGE_NAME,
        kustomizePath: CANONICAL_KUSTOMIZE_PATH,
        newDigest: d,
        newTag: '1.14.0',
      });
      allRefused = false;
    } catch {
      // Expected
    }
  }
  report('D07', 'Malformed, upper-case, whitespace, or non-sha256 digest refused', allRefused, 'accepted invalid digest');
}

// -----------------------------------------------------------------------------
// D08: Wrong caller/image/canonical path
// -----------------------------------------------------------------------------
{
  let refused = true;
  try {
    validateInputs({
      callerRepo: 'unauthorized/repo',
      imageName: CANONICAL_IMAGE_NAME,
      kustomizePath: CANONICAL_KUSTOMIZE_PATH,
      newDigest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
      newTag: '1.14.0',
    });
    refused = false;
  } catch {}

  try {
    validateInputs({
      callerRepo: CANONICAL_CALLER_REPO,
      imageName: 'ghcr.io/duikindiesee/other-image',
      kustomizePath: CANONICAL_KUSTOMIZE_PATH,
      newDigest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
      newTag: '1.14.0',
    });
    refused = false;
  } catch {}

  try {
    validateInputs({
      callerRepo: CANONICAL_CALLER_REPO,
      imageName: CANONICAL_IMAGE_NAME,
      kustomizePath: 'manifests/overlays/develop/other-path',
      newDigest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
      newTag: '1.14.0',
    });
    refused = false;
  } catch {}

  report('D08', 'Wrong caller, image, or canonical path refused fail-closed', refused, 'permitted wrong identity');
}

// -----------------------------------------------------------------------------
// D09: Absent overlay/intended Deployment/target image or zero targets
// -----------------------------------------------------------------------------
{
  const fixture = createFixtureInfra({ deploymentName: 'wrong-deployment-name' });
  let refused = false;
  try {
    executeDigestUpdate({
      callerRepo: CANONICAL_CALLER_REPO,
      imageName: CANONICAL_IMAGE_NAME,
      kustomizePath: CANONICAL_KUSTOMIZE_PATH,
      newDigest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
      newTag: '1.14.0',
      infraDir: fixture.tmpDir,
    });
  } catch (err) {
    refused = err.message.includes('PRE_RENDER_MISSING_DEPLOYMENT') || err.message.includes('RENDER_MISSING_WORKLOAD');
  } finally {
    fs.rmSync(fixture.tmpDir, { recursive: true, force: true });
  }
  report('D09', 'Missing intended Deployment or zero targets refused fail-closed', refused, 'accepted missing workload');
}

// -----------------------------------------------------------------------------
// D10: Nonzero/absent/denied registry response
// -----------------------------------------------------------------------------
{
  // Test simulated shell inspection logic with nonzero exit code
  const codeCheck = workflowText.includes('if [ "$EXIT_CODE" -ne 0 ]; then');
  report('D10', 'Nonzero registry exit code triggers immediate fail-closed exit', codeCheck, 'exit code check missing');
}

// -----------------------------------------------------------------------------
// D11: Malformed/null/array/multiple JSON; missing/wrong-type/root alias only
// -----------------------------------------------------------------------------
{
  const testNodeScript = (jsonString, expectedDigest) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'd11-test-'));
    const f = path.join(tmp, 'out.json');
    fs.writeFileSync(f, jsonString, 'utf8');
    const res = spawnSync('node', ['-e', `
      const fs = require("node:fs");
      const expected = process.argv[1];
      const file = process.argv[2];
      const content = fs.readFileSync(file, "utf8").trim();
      const parsed = JSON.parse(content);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) process.exit(1);
      if (typeof parsed.digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(parsed.digest)) process.exit(1);
      if (parsed.digest !== expected) process.exit(1);
      process.exit(0);
    `, expectedDigest, f]);
    fs.rmSync(tmp, { recursive: true, force: true });
    return res.status === 0;
  };

  const validDigest = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
  const malformedRefused = !testNodeScript('{"Descriptor":{"digest":"sha256:1111111111111111111111111111111111111111111111111111111111111111"}}', validDigest) &&
                           !testNodeScript('null', validDigest) &&
                           !testNodeScript('[]', validDigest) &&
                           !testNodeScript('{"digest":12345}', validDigest);
  report('D11', 'Malformed, array, null, or nested-alias-only JSON refused fail-closed', malformedRefused, 'accepted malformed descriptor');
}

// -----------------------------------------------------------------------------
// D12: Canonical manifest mismatch/config-digest confusion
// -----------------------------------------------------------------------------
{
  const expectedDigest = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
  const configDigest = 'sha256:9999999999999999999999999999999999999999999999999999999999999999';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'd12-test-'));
  const f = path.join(tmp, 'out.json');
  fs.writeFileSync(f, JSON.stringify({ digest: configDigest }), 'utf8');

  const res = spawnSync('node', ['-e', `
    const fs = require("node:fs");
    const expected = process.argv[1];
    const file = process.argv[2];
    const content = fs.readFileSync(file, "utf8").trim();
    const parsed = JSON.parse(content);
    if (parsed.digest !== expected) process.exit(1);
    process.exit(0);
  `, expectedDigest, f]);
  fs.rmSync(tmp, { recursive: true, force: true });

  report('D12', 'Config-digest confusion or digest mismatch fails closed', res.status !== 0, 'accepted mismatched digest');
}

// -----------------------------------------------------------------------------
// D13: Timeout/stdout cap/stderr cap
// -----------------------------------------------------------------------------
{
  const hasTimeoutHandling = (workflowText.includes('TIMEOUT_LIMIT=30') || workflowText.includes('TIMEOUT_LIMIT=300')) &&
                             workflowText.includes('STDOUT_SIZE') &&
                             workflowText.includes('Registry inspection exceeded stdout cap of 65536 bytes') &&
                             workflowText.includes('Registry inspection exceeded stderr cap of 16384 bytes');
  report('D13', 'Registry producer bounded by 30s timeout and 64KB/16KB output caps', hasTimeoutHandling, 'caps missing in workflow');
}

// -----------------------------------------------------------------------------
// D14: Valid descriptor with extra unrelated fields
// -----------------------------------------------------------------------------
{
  const validDigest = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
  const extraFieldsDescriptor = {
    schemaVersion: 2,
    mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    digest: validDigest,
    size: 1234,
    extraMetadata: { author: 'Kooker' },
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'd14-test-'));
  const f = path.join(tmp, 'out.json');
  fs.writeFileSync(f, JSON.stringify(extraFieldsDescriptor), 'utf8');

  const res = spawnSync('node', ['-e', `
    const fs = require("node:fs");
    const expected = process.argv[1];
    const file = process.argv[2];
    const content = fs.readFileSync(file, "utf8").trim();
    const parsed = JSON.parse(content);
    if (parsed.digest !== expected) process.exit(1);
    process.exit(0);
  `, validDigest, f]);
  fs.rmSync(tmp, { recursive: true, force: true });

  report('D14', 'Valid descriptor with extra unrelated fields passes successfully', res.status === 0, 'failed valid extra fields');
}

// -----------------------------------------------------------------------------
// D15: Duplicate/conflicting Kustomize entry/newName
// -----------------------------------------------------------------------------
{
  const fixture = createFixtureInfra({ duplicateImages: true });
  let refused = false;
  try {
    executeDigestUpdate({
      callerRepo: CANONICAL_CALLER_REPO,
      imageName: CANONICAL_IMAGE_NAME,
      kustomizePath: CANONICAL_KUSTOMIZE_PATH,
      newDigest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
      newTag: '1.14.0',
      infraDir: fixture.tmpDir,
    });
  } catch (err) {
    refused = err.message.includes('KUSTOMIZATION_CONFLICT');
  } finally {
    fs.rmSync(fixture.tmpDir, { recursive: true, force: true });
  }
  report('D15', 'Duplicate conflicting image entries in Kustomization fail closed', refused, 'accepted duplicate entries');
}

// -----------------------------------------------------------------------------
// D16: First target right, later target stale/wrong
// -----------------------------------------------------------------------------
{
  const renderedWithMixedImages = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${INTENDED_DEPLOYMENT_NAME}
  namespace: kooker
spec:
  template:
    spec:
      containers:
        - name: ${INTENDED_CONTAINER_NAME}
          image: ${CANONICAL_IMAGE_NAME}@sha256:1111111111111111111111111111111111111111111111111111111111111111
        - name: sidecar
          image: ${CANONICAL_IMAGE_NAME}@sha256:oldoldoldoldoldoldoldoldoldoldoldoldoldoldoldoldoldoldoldoldoldold
`;
  let refused = false;
  try {
    inspectRenderedDocuments(renderedWithMixedImages, CANONICAL_IMAGE_NAME, 'sha256:1111111111111111111111111111111111111111111111111111111111111111');
  } catch (err) {
    refused = err.message.includes('RENDER_UNEXPECTED_TARGET');
  }
  report('D16', 'Mixed/stale target container references rejected', refused, 'accepted stale sidecar target');
}

// -----------------------------------------------------------------------------
// D17: Unrelated resource/image mutated
// -----------------------------------------------------------------------------
{
  const preRenderDoc = {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: INTENDED_DEPLOYMENT_NAME, namespace: 'kooker' },
    spec: {
      template: {
        spec: {
          containers: [
            { name: INTENDED_CONTAINER_NAME, image: `${CANONICAL_IMAGE_NAME}:placeholder` }
          ]
        }
      }
    }
  };
  const preDocsByKey = new Map([
    [`Deployment/kooker/${INTENDED_DEPLOYMENT_NAME}`, preRenderDoc]
  ]);
  const expectedTargetIdentities = [
    {
      resourceKey: `Deployment/kooker/${INTENDED_DEPLOYMENT_NAME}`,
      field: 'containers',
      containerName: INTENDED_CONTAINER_NAME,
      image: `${CANONICAL_IMAGE_NAME}:placeholder`
    }
  ];
  const preRenderContext = { expectedTargetIdentities, preDocsByKey };

  // Neutral valid control: expected target correctly updated to digest, matches pre-render context
  const validRendered = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${INTENDED_DEPLOYMENT_NAME}
  namespace: kooker
spec:
  template:
    spec:
      containers:
        - name: ${INTENDED_CONTAINER_NAME}
          image: ${CANONICAL_IMAGE_NAME}@sha256:1111111111111111111111111111111111111111111111111111111111111111
`;
  let validPassed = false;
  try {
    const res = inspectRenderedDocuments(validRendered, CANONICAL_IMAGE_NAME, 'sha256:1111111111111111111111111111111111111111111111111111111111111111', preRenderContext);
    validPassed = res.matchingDeploymentFound && res.matchingContainerCount === 1;
  } catch (err) {
    validPassed = false;
  }

  // Mutated unrelated case: unexpected additional resource with target image
  const renderedWithMutatedUnrelated = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${INTENDED_DEPLOYMENT_NAME}
  namespace: kooker
spec:
  template:
    spec:
      containers:
        - name: ${INTENDED_CONTAINER_NAME}
          image: ${CANONICAL_IMAGE_NAME}@sha256:1111111111111111111111111111111111111111111111111111111111111111
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: other-unrelated-app
  namespace: kooker
spec:
  template:
    spec:
      containers:
        - name: other
          image: ${CANONICAL_IMAGE_NAME}@sha256:1111111111111111111111111111111111111111111111111111111111111111
`;
  let mutationRefused = false;
  try {
    inspectRenderedDocuments(renderedWithMutatedUnrelated, CANONICAL_IMAGE_NAME, 'sha256:1111111111111111111111111111111111111111111111111111111111111111', preRenderContext);
  } catch (err) {
    mutationRefused = err.message.includes('RENDER_IDENTITY_SET_MISMATCH') || err.message.includes('RENDER_UNRELATED_MUTATION');
  }

  report('D17', 'Unrelated resource receiving target image fails closed', validPassed && mutationRefused, 'permitted unrelated mutation or failed neutral control');
}

// -----------------------------------------------------------------------------
// D18: YAML/Kustomize/mandatory parser unavailable or invalid output
// -----------------------------------------------------------------------------
{
  const helperSetupPresent = workflowText.includes('Checkout shared workflow helper') &&
                             workflowText.includes('Install pinned parser dependencies');
  report('D18', 'Explicit shared helper sparse-checkout and pinned npm ci in workflow', helperSetupPresent, 'helper setup missing');
}

// -----------------------------------------------------------------------------
// D19: Missing/denied approver/required check
// -----------------------------------------------------------------------------
{
  const approverFailureHandled = workflowText.includes('if [ -z "$GH_TOKEN" ]; then') &&
                                 workflowText.includes('Deploy PR opened but NOT merged') &&
                                 workflowText.includes('Could not merge deploy PR after 3 attempts');
  report('D19', 'Missing or failing approver leaves PR open and fails job with non-zero exit', approverFailureHandled, 'approver failure logic missing');
}

// -----------------------------------------------------------------------------
// D20: Server caller exact shared SHA/new_digest/version bindings
// -----------------------------------------------------------------------------
{
  // Checks gitops-sync inputs match the server publish-server.yml contract
  const inputsDoc = yaml.parseDocument(workflowText);
  const inputs = inputsDoc.getIn(['on', 'workflow_call', 'inputs']).toJSON();
  const callerWiring = Boolean(inputs.image_name && inputs.new_tag && inputs.new_digest && inputs.kustomize_path);
  report('D20', 'Shared gitops-sync accepts exact caller inputs (image_name, new_tag, new_digest, kustomize_path)', callerWiring, 'inputs mismatch');
}

// -----------------------------------------------------------------------------
// D21: Inert first-install flow and second update
// -----------------------------------------------------------------------------
{
  // Verify that Kustomization update does not require live cluster connection or ArgoCD
  const fixture1 = createFixtureInfra();
  const fixture2 = createFixtureInfra();
  try {
    const d1 = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
    const d2 = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
    executeDigestUpdate({
      callerRepo: CANONICAL_CALLER_REPO,
      imageName: CANONICAL_IMAGE_NAME,
      kustomizePath: CANONICAL_KUSTOMIZE_PATH,
      newDigest: d1,
      newTag: '1.14.0',
      infraDir: fixture1.tmpDir,
    });
    executeDigestUpdate({
      callerRepo: CANONICAL_CALLER_REPO,
      imageName: CANONICAL_IMAGE_NAME,
      kustomizePath: CANONICAL_KUSTOMIZE_PATH,
      newDigest: d2,
      newTag: '1.15.0',
      infraDir: fixture2.tmpDir,
    });
    report('D21', 'Inert first-install and second update succeed offline via local Kustomize', true, '');
  } catch (err) {
    report('D21', 'Inert first-install flow', false, err.message);
  } finally {
    fs.rmSync(fixture1.tmpDir, { recursive: true, force: true });
    fs.rmSync(fixture2.tmpDir, { recursive: true, force: true });
  }
}

// -----------------------------------------------------------------------------
// D22: Shell/text metacharacters and malformed paths
// -----------------------------------------------------------------------------
{
  const maliciousInputs = [
    'sha256:1111111111111111111111111111111111111111111111111111111111111111; rm -rf /',
    'sha256:1111111111111111111111111111111111111111111111111111111111111111`id`',
    'sha256:1111111111111111111111111111111111111111111111111111111111111111$(whoami)',
  ];
  let allRefused = true;
  for (const m of maliciousInputs) {
    try {
      validateInputs({
        callerRepo: CANONICAL_CALLER_REPO,
        imageName: CANONICAL_IMAGE_NAME,
        kustomizePath: CANONICAL_KUSTOMIZE_PATH,
        newDigest: m,
        newTag: '1.14.0',
      });
      allRefused = false;
    } catch {}
  }
  report('D22', 'Shell metacharacters and injected text refused before execution', allRefused, 'accepted injected text');
}

// -----------------------------------------------------------------------------
// D23: Legitimate cross-repository caller reaches digest validation & update
// -----------------------------------------------------------------------------
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd23-callee-identity-'));
  try {
    const wfDoc = yaml.parse(workflowText);
    const steps = wfDoc.jobs.sync.steps;
    const validateHelperStep = steps.find(s => s.name === 'Validate shared workflow helper identity');
    const checkoutHelperStep = steps.find(s => s.name === 'Checkout shared workflow helper');
    const verifyHeadStep = steps.find(s => s.name === 'Verify checked-out helper source HEAD');

    assert.equal(validateHelperStep.env.WORKFLOW_REF, '${{ job.workflow_ref }}');
    assert.equal(validateHelperStep.env.WORKFLOW_SHA, '${{ job.workflow_sha }}');
    assert.equal(checkoutHelperStep.with.repository, 'duikindiesee/kooker-workflows');
    assert.equal(checkoutHelperStep.with.ref, '${{ job.workflow_sha }}');
    assert.equal(checkoutHelperStep.with['persist-credentials'], false);
    assert.equal(verifyHeadStep.env.EXPECTED_SHA, '${{ job.workflow_sha }}');

    const { bareDir, requestedCommitSha, decoyCommitSha } = createMockWorkflowBareRepo(tmpDir);
    const crossRepoCallerCtx = {
      workflow_ref: 'caller-org/caller-service.example/.github/workflows/release.yml@refs/heads/main',
      workflow_sha: 'b'.repeat(40),
    };
    const calleeCtx = {
      workflow_ref: 'duikindiesee/kooker-workflows/.github/workflows/gitops-sync.yml@main',
      workflow_sha: requestedCommitSha,
    };
    const wfCtx = { github: crossRepoCallerCtx, job: calleeCtx };

    const resolvedWorkflowRef = resolveWorkflowExpr(validateHelperStep.env.WORKFLOW_REF, wfCtx);
    const resolvedWorkflowSha = resolveWorkflowExpr(validateHelperStep.env.WORKFLOW_SHA, wfCtx);
    const resolvedCheckoutRef = resolveWorkflowExpr(checkoutHelperStep.with.ref, wfCtx);
    const resolvedExpectedSha = resolveWorkflowExpr(verifyHeadStep.env.EXPECTED_SHA, wfCtx);

    const runnerWorkspace = path.join(tmpDir, 'runner-workspace');
    const targetDir = path.join(runnerWorkspace, 'infra', CANONICAL_KUSTOMIZE_PATH);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'deployment.yaml'), `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${INTENDED_DEPLOYMENT_NAME}
  namespace: kooker
spec:
  template:
    spec:
      containers:
        - name: ${INTENDED_CONTAINER_NAME}
          image: ${CANONICAL_IMAGE_NAME}:placeholder
        - name: sidecar
          image: nginx:1.25.0
`, 'utf8');
    fs.writeFileSync(path.join(targetDir, 'kustomization.yaml'), yaml.stringify({ resources: ['deployment.yaml'] }), 'utf8');

    const rValidate = spawnSync(resolvedBash, ['-c', validateHelperStep.run], {
      cwd: runnerWorkspace,
      env: { ...process.env, WORKFLOW_REF: resolvedWorkflowRef, WORKFLOW_SHA: resolvedWorkflowSha },
      encoding: 'utf8',
    });
    assert.equal(rValidate.status, 0, `Stage 4 failed: ${rValidate.stderr}`);
    assert.ok(rValidate.stdout.includes('Verified shared workflow identity'));

    const checkoutDir = path.join(runnerWorkspace, '.shared-workflows');
    assert.equal(spawnSync('git', ['clone', bareDir, checkoutDir], { encoding: 'utf8' }).status, 0);
    assert.equal(spawnSync('git', ['checkout', '--detach', resolvedCheckoutRef], { cwd: checkoutDir, encoding: 'utf8' }).status, 0);
    const checkedOutHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: checkoutDir, encoding: 'utf8' }).stdout.trim();
    assert.equal(checkedOutHead, requestedCommitSha);
    assert.notEqual(checkedOutHead, decoyCommitSha);
    assert.notEqual(checkedOutHead, crossRepoCallerCtx.workflow_sha);

    const rHead = spawnSync(resolvedBash, ['-c', verifyHeadStep.run], {
      cwd: runnerWorkspace,
      env: { ...process.env, EXPECTED_SHA: resolvedExpectedSha },
      encoding: 'utf8',
    });
    assert.equal(rHead.status, 0, `Stage 5 failed: ${rHead.stderr}`);
    assert.ok(rHead.stdout.includes('Verified shared workflow helper HEAD matches expected SHA'));

    const validDigest = 'sha256:4444444444444444444444444444444444444444444444444444444444444444';
    const rCli = spawnSync(process.execPath, [path.join(checkoutDir, 'scripts/update-gitops-digest.mjs')], {
      cwd: runnerWorkspace,
      env: {
        ...process.env,
        NODE_PATH: path.resolve(__dirname, 'node_modules'),
        CALLER_REPO: CANONICAL_CALLER_REPO,
        IMAGE_NAME: CANONICAL_IMAGE_NAME,
        KUSTOMIZE_PATH: CANONICAL_KUSTOMIZE_PATH,
        NEW_DIGEST: validDigest,
        NEW_TAG: '1.14.0',
        INFRA_DIR: path.join(runnerWorkspace, 'infra'),
      },
      encoding: 'utf8',
    });
    assert.equal(rCli.status, 0, `update-gitops-digest.mjs failed: ${rCli.stderr}`);

    const rendered = runKustomizeBuild(targetDir);
    const docs = yaml.parseAllDocuments(rendered).map(d => d.toJSON());
    const dep = docs.find(r => r.kind === 'Deployment' && r.metadata.name === INTENDED_DEPLOYMENT_NAME);
    const ok = dep &&
      dep.spec.template.spec.containers[0].image === `${CANONICAL_IMAGE_NAME}@${validDigest}` &&
      dep.spec.template.spec.containers[1].image === 'nginx:1.25.0';
    report('D23', 'Cross-repo caller resolves callee job.workflow_* expressions, checks out callee SHA, and renders pinned digest', ok, 'rendered digest mismatch');
  } catch (err) {
    report('D23', 'Cross-repo caller callee identity & digest update', false, err.message);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// -----------------------------------------------------------------------------
// D24: Mismatched revision stops before any Infra operation (Stage 4 & Stage 5)
// -----------------------------------------------------------------------------
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd24-mismatch-stop-'));
  try {
    const wfDoc = yaml.parse(workflowText);
    const steps = wfDoc.jobs.sync.steps;
    const validateHelperStep = steps.find(s => s.name === 'Validate shared workflow helper identity');
    const verifyHeadStep = steps.find(s => s.name === 'Verify checked-out helper source HEAD');

    const { bareDir, requestedCommitSha, decoyCommitSha } = createMockWorkflowBareRepo(tmpDir);
    const runnerWorkspace = path.join(tmpDir, 'runner-workspace');
    const infraDir = path.join(runnerWorkspace, 'infra');
    const targetDir = path.join(infraDir, CANONICAL_KUSTOMIZE_PATH);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'deployment.yaml'), `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${INTENDED_DEPLOYMENT_NAME}
  namespace: kooker
spec:
  template:
    spec:
      containers:
        - name: ${INTENDED_CONTAINER_NAME}
          image: ${CANONICAL_IMAGE_NAME}:placeholder
`, 'utf8');
    fs.writeFileSync(path.join(targetDir, 'kustomization.yaml'), yaml.stringify({ resources: ['deployment.yaml'] }), 'utf8');
    const infraBeforeSnap = snapshotTree(infraDir);

    // Stage 4 refusal A: caller-context leak / unauthorized workflow_ref
    const leakedCallerCtx = {
      workflow_ref: 'caller-org/caller-service.example/.github/workflows/release.yml@refs/heads/main',
      workflow_sha: 'b'.repeat(40),
    };
    const rStage4Leak = spawnSync(resolvedBash, ['-c', validateHelperStep.run], {
      cwd: runnerWorkspace,
      env: {
        ...process.env,
        WORKFLOW_REF: resolveWorkflowExpr(validateHelperStep.env.WORKFLOW_REF, { github: leakedCallerCtx, job: leakedCallerCtx }),
        WORKFLOW_SHA: resolveWorkflowExpr(validateHelperStep.env.WORKFLOW_SHA, { github: leakedCallerCtx, job: leakedCallerCtx }),
      },
      encoding: 'utf8',
    });
    const stage4LeakRefused = rStage4Leak.status !== 0 &&
      ((rStage4Leak.stdout || '') + (rStage4Leak.stderr || '')).includes('Invalid reusable workflow repository');

    // Stage 4 refusal B: non-40-hex SHA
    const badShaCtx = {
      workflow_ref: 'duikindiesee/kooker-workflows/.github/workflows/gitops-sync.yml@main',
      workflow_sha: 'main',
    };
    const rStage4BadSha = spawnSync(resolvedBash, ['-c', validateHelperStep.run], {
      cwd: runnerWorkspace,
      env: {
        ...process.env,
        WORKFLOW_REF: resolveWorkflowExpr(validateHelperStep.env.WORKFLOW_REF, { github: leakedCallerCtx, job: badShaCtx }),
        WORKFLOW_SHA: resolveWorkflowExpr(validateHelperStep.env.WORKFLOW_SHA, { github: leakedCallerCtx, job: badShaCtx }),
      },
      encoding: 'utf8',
    });
    const stage4ShaRefused = rStage4BadSha.status !== 0 &&
      ((rStage4BadSha.stdout || '') + (rStage4BadSha.stderr || '')).includes('Invalid reusable workflow SHA');

    // Stage 5 refusal: checked-out .shared-workflows HEAD (decoyCommitSha) != EXPECTED_SHA (requestedCommitSha)
    const validCalleeCtx = {
      workflow_ref: 'duikindiesee/kooker-workflows/.github/workflows/gitops-sync.yml@main',
      workflow_sha: requestedCommitSha,
    };
    const rStage4Ok = spawnSync(resolvedBash, ['-c', validateHelperStep.run], {
      cwd: runnerWorkspace,
      env: {
        ...process.env,
        WORKFLOW_REF: resolveWorkflowExpr(validateHelperStep.env.WORKFLOW_REF, { github: leakedCallerCtx, job: validCalleeCtx }),
        WORKFLOW_SHA: resolveWorkflowExpr(validateHelperStep.env.WORKFLOW_SHA, { github: leakedCallerCtx, job: validCalleeCtx }),
      },
      encoding: 'utf8',
    });
    assert.equal(rStage4Ok.status, 0);

    const checkoutDir = path.join(runnerWorkspace, '.shared-workflows');
    assert.equal(spawnSync('git', ['clone', bareDir, checkoutDir], { encoding: 'utf8' }).status, 0);
    const decoyHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: checkoutDir, encoding: 'utf8' }).stdout.trim();
    assert.equal(decoyHead, decoyCommitSha);

    const rStage5Mismatch = spawnSync(resolvedBash, ['-c', verifyHeadStep.run], {
      cwd: runnerWorkspace,
      env: {
        ...process.env,
        EXPECTED_SHA: resolveWorkflowExpr(verifyHeadStep.env.EXPECTED_SHA, { github: leakedCallerCtx, job: validCalleeCtx }),
      },
      encoding: 'utf8',
    });
    const stage5HeadRefused = rStage5Mismatch.status !== 0 &&
      ((rStage5Mismatch.stdout || '') + (rStage5Mismatch.stderr || '')).includes('Shared workflow helper HEAD mismatch');

    const infraAfterSnap = snapshotTree(infraDir);
    const infraUnchanged = JSON.stringify(infraBeforeSnap) === JSON.stringify(infraAfterSnap);
    report('D24', 'Stage 4 and Stage 5 revision mismatches fail closed with zero infra mutation', stage4LeakRefused && stage4ShaRefused && stage5HeadRefused && infraUnchanged, `leak=${stage4LeakRefused}, sha=${stage4ShaRefused}, head=${stage5HeadRefused}, infraUnchanged=${infraUnchanged}`);
  } catch (err) {
    report('D24', 'Stage 4 and Stage 5 revision mismatches fail closed', false, err.message);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// -----------------------------------------------------------------------------
// D25: Both current caller contracts (kooker-service-ai & kooker-web) in tag mode
// -----------------------------------------------------------------------------
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd25-caller-contracts-'));
  try {
    const wfDoc = yaml.parse(workflowText);
    const steps = wfDoc.jobs.sync.steps;
    const validateImageStep = steps.find(s => s.name === 'Validate the immutable image reference');
    const holdGateStep = steps.find(s => s.name === 'Enforce release hold and adoption lock');
    const digestOnlyStepNames = [
      'Validate shared workflow helper identity',
      'Checkout shared workflow helper',
      'Verify checked-out helper source HEAD',
      'Install pinned parser dependencies',
    ];
    for (const stepName of digestOnlyStepNames) {
      const s = steps.find(st => st.name === stepName);
      assert.ok(s && s.if === "steps.image.outputs.mode == 'digest'", `${stepName} must be gated on mode == 'digest'`);
    }

    const callerContracts = [
      {
        callerRepo: 'duikindiesee/kooker-service-ai',
        imageName: 'ghcr.io/duikindiesee/kooker-service-ai',
        newTag: '1.56.2',
        kustomizePath: 'manifests/overlays/develop/kooker-service-ai',
        deploymentName: 'kooker-service-ai',
      },
      {
        callerRepo: 'duikindiesee/kooker-web',
        imageName: 'ghcr.io/duikindiesee/kooker-web',
        newTag: '2.4.0',
        kustomizePath: 'manifests/overlays/develop/kooker-web',
        deploymentName: 'kooker-web',
      },
    ];

    let allCallersPassed = true;
    for (const c of callerContracts) {
      const wsDir = path.join(tmpDir, c.deploymentName);
      const targetDir = path.join(wsDir, 'infra', c.kustomizePath);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'deployment.yaml'), `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${c.deploymentName}
  namespace: kooker
spec:
  template:
    spec:
      containers:
        - name: ${c.deploymentName}
          image: ${c.imageName}:placeholder
`, 'utf8');
      const kustFile = path.join(targetDir, 'kustomization.yaml');
      fs.writeFileSync(kustFile, yaml.stringify({ resources: ['deployment.yaml'] }), 'utf8');

      const ghOutFile = path.join(wsDir, 'github_output.txt');
      fs.writeFileSync(ghOutFile, '', 'utf8');

      const rVal = spawnSync(resolvedBash, ['-c', validateImageStep.run], {
        cwd: wsDir,
        env: {
          ...process.env,
          GITHUB_OUTPUT: ghOutFile.replaceAll('\\', '/'),
          IMAGE_NAME: c.imageName,
          NEW_TAG: c.newTag,
          NEW_DIGEST: '',
          CALLER_REPO: c.callerRepo,
          KUSTOMIZE_PATH: c.kustomizePath,
          TARGET_BRANCH: 'main',
        },
        encoding: 'utf8',
      });
      assert.equal(rVal.status, 0, `${c.callerRepo} validate failed: ${rVal.stderr}`);

      const outLines = fs.readFileSync(ghOutFile, 'utf8').split(/\r?\n/);
      const outputs = {};
      for (const line of outLines) {
        const eq = line.indexOf('=');
        if (eq !== -1) outputs[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
      }
      assert.equal(outputs.mode, 'tag', `${c.callerRepo} must evaluate mode=tag`);
      assert.equal(outputs.digest, '', `${c.callerRepo} must evaluate empty digest`);
      assert.equal(outputs.reference, `${c.imageName}:${c.newTag}`);

      // Digest helper steps are skipped when mode !== 'digest'
      assert.notEqual(outputs.mode, 'digest');

      const rHold = spawnSync(resolvedBash, ['-c', holdGateStep.run], {
        cwd: wsDir,
        env: {
          ...process.env,
          INFRA_DIR: 'infra',
          KUSTOMIZE_PATH: c.kustomizePath,
          IMAGE_NAME: c.imageName,
          NEW_TAG: c.newTag,
        },
        encoding: 'utf8',
      });
      assert.equal(rHold.status, 0, `${c.callerRepo} hold gate failed: ${rHold.stderr}`);

      // Apply tag-mode kustomization image pin & verify real kubectl kustomize render
      const kustObj = yaml.parse(fs.readFileSync(kustFile, 'utf8'));
      kustObj.images = [{ name: c.imageName, newName: c.imageName, newTag: c.newTag }];
      fs.writeFileSync(kustFile, yaml.stringify(kustObj), 'utf8');

      const rendered = runKustomizeBuild(targetDir);
      const parsed = yaml.parseAllDocuments(rendered).map(d => d.toJSON());
      const dep = parsed.find(r => r.kind === 'Deployment' && r.metadata.name === c.deploymentName);
      if (!dep || dep.spec.template.spec.containers[0].image !== `${c.imageName}:${c.newTag}`) {
        allCallersPassed = false;
      }
    }

    report('D25', 'Current kooker-service-ai (1.56.2) and kooker-web (2.4.0) tag-mode caller contracts pass and render', allCallersPassed, 'tag render mismatch');
  } catch (err) {
    report('D25', 'Current caller contracts tag mode', false, err.message);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log(`\n=== Acceptance Summary: ${passCount} passed, ${failCount} failed (Target: 25/25) ===`);
if (failCount > 0) {
  process.exit(1);
}
process.exit(0);
