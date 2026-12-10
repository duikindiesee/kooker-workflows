// tests/check-verify-ghcr-image.test.cjs
// Deterministic, kooker-workflows-owned fixture suite for PR #57 reconciliation:
//   - .github/workflows/verify-ghcr-image.yml
//   - .github/workflows/verify-ghcr-image-fixtures.yml
//   - scripts/lib/oci-verify.js & scripts/verify-oci-image.mjs
// Exercises a real local HTTP OCI Distribution v2 registry on 127.0.0.1 for:
//   1. Single-platform manifest + OCI revision/version labels (PASS)
//   2. Multi-arch OCI index (linux/amd64 + linux/arm64, attestation manifest ignored) (PASS)
//   3. Genuine missing-image negative control (FAIL CLOSED)
//   4. Mismatched OCI revision label negative control (FAIL CLOSED)
//   5. Mismatched OCI version label negative control (FAIL CLOSED)
//   6. Missing OCI labels when required (FAIL CLOSED)
//   7. Mismatched root manifest_digest & mismatched platform_digests (FAIL CLOSED)
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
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

const yaml = require(path.resolve(__dirname, 'node_modules/yaml'));

const REPO_ROOT = path.resolve(__dirname, '..');
const bashBin = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
const resolvedBash = fs.existsSync(bashBin) ? bashBin : 'bash';

function sha256Digest(str) {
  return `sha256:${crypto.createHash('sha256').update(str, 'utf8').digest('hex')}`;
}

function startLocalOciRegistry(fixtures) {
  const manifests = new Map();
  const blobs = new Map();

  for (const fx of fixtures) {
    if (fx.type === 'single') {
      const cfgJson = JSON.stringify({
        os: fx.os,
        architecture: fx.arch,
        config: { Labels: fx.labels },
      });
      const cfgDigest = sha256Digest(cfgJson);
      blobs.set(cfgDigest, cfgJson);

      const manifestObj = {
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        config: {
          mediaType: 'application/vnd.oci.image.config.v1+json',
          digest: cfgDigest,
          size: Buffer.byteLength(cfgJson, 'utf8'),
        },
        layers: [],
      };
      const manifestJson = JSON.stringify(manifestObj);
      const manifestDigest = sha256Digest(manifestJson);
      manifests.set(`${fx.repo}:${fx.tag}`, { digest: manifestDigest, body: manifestJson, mediaType: manifestObj.mediaType });
      manifests.set(`${fx.repo}@${manifestDigest}`, { digest: manifestDigest, body: manifestJson, mediaType: manifestObj.mediaType });
      fx.expectedManifestDigest = manifestDigest;
      fx.expectedPlatformDigests = { [`${fx.os}/${fx.arch}`]: manifestDigest };
    } else if (fx.type === 'multiarch') {
      const descriptors = [];
      const expectedPlatforms = {};
      for (const plat of fx.platforms) {
        const cfgJson = JSON.stringify({
          os: plat.os,
          architecture: plat.arch,
          config: { Labels: fx.labels },
        });
        const cfgDigest = sha256Digest(cfgJson);
        blobs.set(cfgDigest, cfgJson);

        const childManifest = {
          schemaVersion: 2,
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          config: {
            mediaType: 'application/vnd.oci.image.config.v1+json',
            digest: cfgDigest,
            size: Buffer.byteLength(cfgJson, 'utf8'),
          },
          layers: [],
        };
        const childJson = JSON.stringify(childManifest);
        const childDigest = sha256Digest(childJson);
        manifests.set(`${fx.repo}@${childDigest}`, { digest: childDigest, body: childJson, mediaType: childManifest.mediaType });
        descriptors.push({
          mediaType: childManifest.mediaType,
          digest: childDigest,
          size: Buffer.byteLength(childJson, 'utf8'),
          platform: { os: plat.os, architecture: plat.arch },
        });
        expectedPlatforms[`${plat.os}/${plat.arch}`] = childDigest;
      }

      descriptors.push({
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        digest: sha256Digest('attestation-stub'),
        size: 16,
        annotations: {
          'vnd.docker.reference.type': 'attestation-manifest',
          'vnd.docker.reference.digest': descriptors[0].digest,
        },
        platform: { os: 'unknown', architecture: 'unknown' },
      });

      const indexObj = {
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.index.v1+json',
        manifests: descriptors,
      };
      const indexJson = JSON.stringify(indexObj);
      const indexDigest = sha256Digest(indexJson);
      manifests.set(`${fx.repo}:${fx.tag}`, { digest: indexDigest, body: indexJson, mediaType: indexObj.mediaType });
      manifests.set(`${fx.repo}@${indexDigest}`, { digest: indexDigest, body: indexJson, mediaType: indexObj.mediaType });
      fx.expectedManifestDigest = indexDigest;
      fx.expectedPlatformDigests = expectedPlatforms;
    }
  }

  const server = http.createServer((req, res) => {
    const urlPath = req.url.split('?')[0];
    if (urlPath === '/v2/') {
      res.writeHead(200, { 'Docker-Distribution-Api-Version': 'registry/2.0' });
      res.end('{}');
      return;
    }
    const mMatch = /^\/v2\/(.+)\/manifests\/([^/]+)$/.exec(urlPath);
    if (mMatch) {
      const repo = mMatch[1];
      const ref = decodeURIComponent(mMatch[2]);
      const key = ref.startsWith('sha256:') ? `${repo}@${ref}` : `${repo}:${ref}`;
      const entry = manifests.get(key);
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: [{ code: 'MANIFEST_UNKNOWN' }] }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': entry.mediaType,
        'Docker-Content-Digest': entry.digest,
      });
      res.end(entry.body);
      return;
    }
    const bMatch = /^\/v2\/(.+)\/blobs\/(sha256:[a-f0-9]{64})$/.exec(urlPath);
    if (bMatch) {
      const blob = blobs.get(bMatch[2]);
      if (!blob) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/vnd.oci.image.config.v1+json' });
      res.end(blob);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function main() {
  const verifyRaw = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/verify-ghcr-image.yml'), 'utf8');
  const fixturesRaw = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/verify-ghcr-image-fixtures.yml'), 'utf8');
  assert.ok(!fixturesRaw.includes('kooker-service-user:1.29.4'), 'Retention-vulnerable fixture tag must not be used');
  assert.ok(!fixturesRaw.includes('1.29.4'), 'Retention-vulnerable 1.29.4 reference must be removed');
  assert.match(fixturesRaw, /0\.0\.0-verify-ghcr-image-fixture-never-published/, 'Must retain genuine missing-image negative control');

  const verifyWf = yaml.parse(verifyRaw);
  assert.ok(verifyWf.on.workflow_call.inputs.image_name && verifyWf.on.workflow_call.inputs.tag);
  assert.ok(verifyWf.on.workflow_call.outputs.manifest_digest && verifyWf.on.workflow_call.outputs.platform_digests);
  console.log('PASS verify-ghcr-image workflow contract & #57 retention-fixture removal');

  const sourceSha = 'd'.repeat(40);
  const singleFx = {
    type: 'single',
    repo: 'duikindiesee/kooker-workflows-fixture',
    tag: '1.0.0-single',
    os: 'linux',
    arch: 'amd64',
    labels: {
      'org.opencontainers.image.revision': sourceSha,
      'org.opencontainers.image.version': '1.0.0',
    },
  };
  const multiFx = {
    type: 'multiarch',
    repo: 'duikindiesee/kooker-workflows-fixture',
    tag: '1.0.0-multiarch',
    platforms: [
      { os: 'linux', arch: 'amd64' },
      { os: 'linux', arch: 'arm64' },
    ],
    labels: {
      'org.opencontainers.image.revision': sourceSha,
      'org.opencontainers.image.version': '1.0.0',
    },
  };
  const unlabeledFx = {
    type: 'single',
    repo: 'duikindiesee/kooker-workflows-fixture',
    tag: '1.0.0-unlabeled',
    os: 'linux',
    arch: 'amd64',
    labels: {},
  };

  const { server, port } = await startLocalOciRegistry([singleFx, multiFx, unlabeledFx]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-ghcr-test-'));
  try {
    const verifyCli = path.join(REPO_ROOT, 'scripts/verify-oci-image.mjs');
    const baseImage = `127.0.0.1:${port}/duikindiesee/kooker-workflows-fixture`;

    const out1 = path.join(tmpDir, 'out1.txt');
    fs.writeFileSync(out1, '', 'utf8');
    const rSingle = await spawnAsync(process.execPath, [verifyCli], {
      env: {
        ...process.env,
        IMAGE_NAME: baseImage,
        IMAGE_TAG: '1.0.0-single',
        EXPECTED_DIGEST: singleFx.expectedManifestDigest,
        EXPECTED_PLATFORM_DIGESTS: JSON.stringify(singleFx.expectedPlatformDigests),
        EXPECTED_SOURCE_SHA: sourceSha,
        EXPECTED_VERSION: '1.0.0',
        REQUIRE_OCI_LABELS: 'true',
        ALLOW_LOOPBACK_REGISTRY: 'true',
        GITHUB_OUTPUT: out1,
      },
      encoding: 'utf8',
    });
    assert.equal(rSingle.status, 0, rSingle.stderr);
    const out1Text = fs.readFileSync(out1, 'utf8');
    assert.match(out1Text, new RegExp(`^manifest_digest=${singleFx.expectedManifestDigest}$`, 'm'));
    assert.match(out1Text, /^oci_version=1\.0\.0$/m);
    assert.equal(JSON.parse(/^platform_digests=(.+)$/m.exec(out1Text)[1])['linux/amd64'], singleFx.expectedManifestDigest);
    console.log('PASS positive single-platform OCI fixture');

    const out2 = path.join(tmpDir, 'out2.txt');
    fs.writeFileSync(out2, '', 'utf8');
    const rMulti = await spawnAsync(process.execPath, [verifyCli], {
      env: {
        ...process.env,
        IMAGE_NAME: baseImage,
        IMAGE_TAG: '1.0.0-multiarch',
        EXPECTED_DIGEST: multiFx.expectedManifestDigest,
        EXPECTED_PLATFORM_DIGESTS: JSON.stringify(multiFx.expectedPlatformDigests),
        EXPECTED_SOURCE_SHA: sourceSha,
        EXPECTED_VERSION: '1.0.0',
        REQUIRE_OCI_LABELS: 'true',
        ALLOW_LOOPBACK_REGISTRY: 'true',
        GITHUB_OUTPUT: out2,
      },
      encoding: 'utf8',
    });
    assert.equal(rMulti.status, 0, rMulti.stderr);
    const out2Platforms = JSON.parse(/^platform_digests=(.+)$/m.exec(fs.readFileSync(out2, 'utf8'))[1]);
    assert.deepEqual(Object.keys(out2Platforms).sort(), ['linux/amd64', 'linux/arm64']);
    console.log('PASS positive multi-arch OCI index fixture (attestation-manifest excluded)');

    const negativeCases = [
      ['missing image tag', { IMAGE_TAG: '0.0.0-verify-ghcr-image-fixture-never-published' }],
      ['mismatched revision label', { IMAGE_TAG: '1.0.0-single', EXPECTED_SOURCE_SHA: 'e'.repeat(40) }],
      ['mismatched version label', { IMAGE_TAG: '1.0.0-single', EXPECTED_VERSION: '9.9.9' }],
      ['missing required OCI labels', { IMAGE_TAG: '1.0.0-unlabeled', REQUIRE_OCI_LABELS: 'true' }],
      ['mismatched root manifest_digest', { IMAGE_TAG: '1.0.0-multiarch', EXPECTED_DIGEST: `sha256:${'f'.repeat(64)}` }],
      [
        'mismatched platform_digests',
        { IMAGE_TAG: '1.0.0-multiarch', EXPECTED_PLATFORM_DIGESTS: JSON.stringify({ 'linux/amd64': `sha256:${'f'.repeat(64)}`, 'linux/arm64': multiFx.expectedPlatformDigests['linux/arm64'] }) },
      ],
    ];

    for (const [label, overrides] of negativeCases) {
      const rNeg = await spawnAsync(process.execPath, [verifyCli], {
        env: {
          ...process.env,
          IMAGE_NAME: baseImage,
          ALLOW_LOOPBACK_REGISTRY: 'true',
          ...overrides,
        },
        encoding: 'utf8',
      });
      assert.notEqual(rNeg.status, 0, `Negative control '${label}' must fail closed`);
    }
    console.log(`PASS all ${negativeCases.length} negative OCI controls failed closed`);

    const inspectStep = verifyWf.jobs.verify.steps.find((s) => s.name === 'Prove the exact tag, labels, and platform digests in the registry');
    assert.ok(inspectStep, 'Missing inspect step in verify-ghcr-image.yml');

    const workDir = path.join(tmpDir, 'wf-step-run');
    fs.mkdirSync(path.join(workDir, '.shared-workflows'), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, 'scripts'), path.join(workDir, '.shared-workflows/scripts'), { recursive: true });
    const mockBin = path.join(tmpDir, 'mock-docker-bin');
    fs.mkdirSync(mockBin, { recursive: true });
    const inspectedPayload = {
      name: 'ghcr.io/duikindiesee/kooker-workflows-fixture:1.0.0-single',
      manifest: {
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        digest: singleFx.expectedManifestDigest,
        size: 400,
      },
      image: {
        os: 'linux',
        architecture: 'amd64',
        config: { Labels: singleFx.labels },
      },
    };
    const inspectFixtureFile = path.join(tmpDir, 'docker-inspect.json');
    fs.writeFileSync(inspectFixtureFile, JSON.stringify(inspectedPayload), 'utf8');
    const dockerShim = path.join(mockBin, 'docker');
    fs.writeFileSync(dockerShim, `#!/usr/bin/env bash\nif [[ "$*" == *"imagetools inspect"* ]]; then cat "${inspectFixtureFile.replaceAll('\\', '/')}"; exit 0; fi\nexit 1\n`, 'utf8');
    fs.chmodSync(dockerShim, 0o755);

    const stepOut = path.join(tmpDir, 'step-out.txt');
    fs.writeFileSync(stepOut, '', 'utf8');
    const rStep = spawnSync(resolvedBash, ['-c', inspectStep.run], {
      cwd: workDir,
      env: {
        ...process.env,
        PATH: `${mockBin}${path.delimiter}${process.env.PATH}`,
        RUNNER_TEMP: tmpDir,
        GITHUB_OUTPUT: stepOut,
        IMAGE_REFERENCE: 'ghcr.io/duikindiesee/kooker-workflows-fixture:1.0.0-single',
        IMAGE_NAME: 'ghcr.io/duikindiesee/kooker-workflows-fixture',
        IMAGE_TAG: '1.0.0-single',
        EXPECTED_DIGEST: singleFx.expectedManifestDigest,
        EXPECTED_PLATFORM_DIGESTS: JSON.stringify(singleFx.expectedPlatformDigests),
        EXPECTED_SOURCE_SHA: sourceSha,
        EXPECTED_VERSION: '1.0.0',
        REQUIRE_OCI_LABELS: 'true',
      },
      encoding: 'utf8',
    });
    assert.equal(rStep.status, 0, rStep.stderr);
    assert.match(fs.readFileSync(stepOut, 'utf8'), new RegExp(`^manifest_digest=${singleFx.expectedManifestDigest}$`, 'm'));
    console.log('PASS actual verify-ghcr-image.yml inspect step execution with mocked buildx');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    server.close();
  }
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});