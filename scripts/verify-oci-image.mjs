#!/usr/bin/env node
// scripts/verify-oci-image.mjs
// Verifies OCI manifest digest, platform digests, and org.opencontainers.image.* labels.
// Reads configuration strictly from environment variables:
//   IMAGE_NAME, IMAGE_TAG (or TAG), INSPECT_JSON_FILE (optional),
//   EXPECTED_DIGEST (optional), EXPECTED_PLATFORM_DIGESTS (optional JSON),
//   EXPECTED_SOURCE_SHA (optional), EXPECTED_VERSION (optional),
//   REQUIRE_OCI_LABELS ('true'|'false'), ALLOW_LOOPBACK_REGISTRY ('true'|'false'),
//   GITHUB_OUTPUT (optional), RESULT_JSON_FILE (optional)

import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  validateOciInputs,
  verifyInspectedPayload,
  inspectLoopbackRegistryHttp,
  readInspectFile,
} = require('./lib/oci-verify.js');

async function main() {
  const imageName = (process.env.IMAGE_NAME || '').trim();
  const tag = (process.env.IMAGE_TAG || process.env.TAG || '').trim();
  const expectedDigest = (process.env.EXPECTED_DIGEST || '').trim();
  const expectedPlatformDigestsRaw = (process.env.EXPECTED_PLATFORM_DIGESTS || '').trim();
  const expectedSourceSha = (process.env.EXPECTED_SOURCE_SHA || '').trim();
  const expectedVersion = (process.env.EXPECTED_VERSION || '').trim();
  const requireOciLabels = (process.env.REQUIRE_OCI_LABELS || 'false').trim() === 'true';
  const allowLoopbackRegistry = (process.env.ALLOW_LOOPBACK_REGISTRY || 'false').trim() === 'true';
  const inspectFile = (process.env.INSPECT_JSON_FILE || '').trim();
  const resultJsonFile = (process.env.RESULT_JSON_FILE || '').trim();
  const githubOutput = (process.env.GITHUB_OUTPUT || '').trim();

  const validated = validateOciInputs({
    imageName,
    tag,
    expectedDigest,
    expectedPlatformDigests: expectedPlatformDigestsRaw || null,
    expectedSourceSha,
    expectedVersion,
    allowLoopbackRegistry,
  });

  let rawPayload;
  if (inspectFile) {
    rawPayload = readInspectFile(inspectFile);
  } else if (allowLoopbackRegistry && /^(127\.0\.0\.1|localhost):/.test(imageName)) {
    rawPayload = await inspectLoopbackRegistryHttp(imageName, tag);
  } else {
    throw new Error('OCI_INPUT_ERROR: Either INSPECT_JSON_FILE or loopback registry mode must be provided');
  }

  const verified = verifyInspectedPayload(rawPayload, {
    expectedDigest: validated.expectedDigest,
    expectedPlatformDigests: validated.expectedPlatformDigests,
    expectedSourceSha: validated.expectedSourceSha,
    expectedVersion: validated.expectedVersion,
    requireOciLabels,
  });

  if (resultJsonFile) {
    fs.writeFileSync(resultJsonFile, `${JSON.stringify(verified, null, 2)}\n`, 'utf8');
  }

  if (githubOutput) {
    const platformJson = JSON.stringify(verified.platform_digests);
    const lines = [
      `manifest_digest=${verified.manifest_digest}`,
      `platform_digests=${platformJson}`,
      `oci_revision=${verified.oci_labels['org.opencontainers.image.revision']}`,
      `oci_version=${verified.oci_labels['org.opencontainers.image.version']}`,
    ];
    fs.appendFileSync(githubOutput, `${lines.join('\n')}\n`, 'utf8');
  }

  console.log(
    `Verified OCI image ${validated.reference}: manifest_digest=${verified.manifest_digest}, platforms=${Object.keys(verified.platform_digests).join(',')}`
  );
}

main().catch((err) => {
  console.error(`::error::${err.message}`);
  process.exit(1);
});