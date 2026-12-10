#!/usr/bin/env node
// scripts/dispatch-release-declaration.mjs
// Builds/validates a canonical kooker.release-declaration/v1 record and dispatches it
// to kooker-infra's aggregate reconciler via repository_dispatch or workflow_dispatch.

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SCHEMA_VERSION, canonicalizeDeclaration } = require('./lib/release-declaration.js');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function postJson(urlStr, token, bodyObj, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(urlStr);
    if (
      parsedUrl.protocol !== 'https:' &&
      !(parsedUrl.protocol === 'http:' && LOOPBACK_HOSTS.has(parsedUrl.hostname))
    ) {
      reject(new Error(`DISPATCH_PROTOCOL_ERROR: Plaintext http: API URL is restricted to loopback hosts`));
      return;
    }

    const payload = JSON.stringify(bodyObj);
    const transport = parsedUrl.protocol === 'http:' ? http : https;
    const req = transport.request(
      {
        method: 'POST',
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'http:' ? 80 : 443),
        path: parsedUrl.pathname + parsedUrl.search,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload, 'utf8'),
          'User-Agent': 'kooker-workflows-gitops-sync',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (data.length < 65536) data += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      }
    );
    req.on('timeout', () => req.destroy(new Error(`DISPATCH_TIMEOUT: Request timed out after ${timeoutMs}ms`)));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function buildDeclarationFromEnv() {
  const rawProvided = (process.env.RELEASE_DECLARATION_JSON || '').trim();
  if (rawProvided) {
    let parsed;
    try {
      parsed = JSON.parse(rawProvided);
    } catch {
      throw new Error('DISPATCH_INPUT_ERROR: RELEASE_DECLARATION_JSON is not valid JSON');
    }
    return parsed;
  }

  const kustomizePath = (process.env.KUSTOMIZE_PATH || '').trim();
  const inferredApp = kustomizePath.split('/').filter(Boolean).pop() || '';
  const app = (process.env.APP_NAME || inferredApp).trim();
  const repository = (process.env.CALLER_REPO || '').trim();
  const environment = (process.env.ENVIRONMENT || 'kooker1-develop').trim();
  const version = (process.env.NEW_TAG || '').trim();
  const sourceSha = (process.env.SOURCE_SHA || '').trim();
  const runId = (process.env.RUN_ID || '').trim();
  const workflowRef = (process.env.WORKFLOW_REF || '').trim();
  const workflowSha = (process.env.WORKFLOW_SHA || '').trim();
  const serverUrl = (process.env.GITHUB_SERVER_URL || 'https://github.com').trim().replace(/\/+$/, '');
  const publisherUrl = `${serverUrl}/${repository}/actions/runs/${runId}`;

  const imageName = (process.env.IMAGE_NAME || '').trim();
  const manifestDigest = (process.env.VERIFIED_MANIFEST_DIGEST || process.env.NEW_DIGEST || '').trim();
  const platformDigestsRaw = (process.env.VERIFIED_PLATFORM_DIGESTS || '').trim();
  const ociRev = (process.env.VERIFIED_OCI_REVISION || '').trim();
  const ociVer = (process.env.VERIFIED_OCI_VERSION || '').trim();

  let platformDigests;
  try {
    platformDigests = JSON.parse(platformDigestsRaw);
  } catch {
    throw new Error('DISPATCH_INPUT_ERROR: VERIFIED_PLATFORM_DIGESTS must be valid JSON');
  }

  const requiredChecksPassed = (process.env.REQUIRED_CHECKS_PASSED || 'true').trim() === 'true';
  let skippedChecks;
  try {
    skippedChecks = JSON.parse((process.env.SKIPPED_REQUIRED_CHECKS || '[]').trim() || '[]');
  } catch {
    throw new Error('DISPATCH_INPUT_ERROR: SKIPPED_REQUIRED_CHECKS must be a JSON array');
  }

  let dependencies;
  try {
    dependencies = JSON.parse((process.env.DEPENDENCIES_JSON || '[]').trim() || '[]');
  } catch {
    throw new Error('DISPATCH_INPUT_ERROR: DEPENDENCIES_JSON must be a JSON array');
  }

  return {
    schema_version: SCHEMA_VERSION,
    environment,
    app,
    repository,
    version,
    source_sha: sourceSha,
    publisher_run: {
      run_id: runId,
      workflow_ref: workflowRef,
      workflow_sha: workflowSha,
      url: publisherUrl,
    },
    image: {
      name: imageName,
      tag: version,
      manifest_digest: manifestDigest,
      platform_digests: platformDigests,
      oci_labels: {
        'org.opencontainers.image.revision': ociRev,
        'org.opencontainers.image.version': ociVer,
      },
    },
    kustomize_path: kustomizePath,
    ci_evidence: {
      required_checks_passed: requiredChecksPassed,
      skipped_required_checks: skippedChecks,
    },
    dependencies,
  };
}

async function main() {
  const token = (process.env.GH_TOKEN || '').trim();
  if (!token) {
    throw new Error('DISPATCH_AUTH_ERROR: GH_TOKEN (MAVEN_PUBLISH_TOKEN) is required for release declaration dispatch');
  }

  const infraRepo = (process.env.INFRA_REPOSITORY || 'duikindiesee/kooker-infra').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(infraRepo)) {
    throw new Error(`DISPATCH_INPUT_ERROR: invalid INFRA_REPOSITORY '${infraRepo}'`);
  }

  const dispatchMode = (process.env.DISPATCH_MODE || 'repository_dispatch').trim();
  if (dispatchMode !== 'repository_dispatch' && dispatchMode !== 'workflow_dispatch') {
    throw new Error(`DISPATCH_INPUT_ERROR: invalid DISPATCH_MODE '${dispatchMode}'`);
  }

  const targetBranch = (process.env.TARGET_BRANCH || 'main').trim();
  const workflowFile = (process.env.RECONCILER_WORKFLOW || 'aggregate-kooker1-release.yml').trim();
  if (!/^[A-Za-z0-9._-]+\.ya?ml$/.test(workflowFile)) {
    throw new Error(`DISPATCH_INPUT_ERROR: invalid RECONCILER_WORKFLOW '${workflowFile}'`);
  }

  const apiBase = (process.env.GITHUB_API_URL || 'https://api.github.com').trim().replace(/\/+$/, '');
  const rawDecl = buildDeclarationFromEnv();

  // Cross-check caller context when provided
  const callerRepo = (process.env.CALLER_REPO || '').trim();
  if (callerRepo && rawDecl.repository !== callerRepo) {
    throw new Error(`DISPATCH_MISMATCH: declaration repository '${rawDecl.repository}' !== caller '${callerRepo}'`);
  }
  const expectedSha = (process.env.SOURCE_SHA || '').trim();
  if (expectedSha && rawDecl.source_sha !== expectedSha) {
    throw new Error(`DISPATCH_MISMATCH: declaration source_sha '${rawDecl.source_sha}' !== input '${expectedSha}'`);
  }

  const { declaration, json, sha256 } = canonicalizeDeclaration(rawDecl);

  let endpoint;
  let requestBody;
  if (dispatchMode === 'repository_dispatch') {
    endpoint = `${apiBase}/repos/${infraRepo}/dispatches`;
    requestBody = {
      event_type: 'kooker-release-declaration',
      client_payload: {
        schema_version: SCHEMA_VERSION,
        declaration,
      },
    };
  } else {
    endpoint = `${apiBase}/repos/${infraRepo}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`;
    requestBody = {
      ref: targetBranch,
      inputs: {
        declaration_json: json,
      },
    };
  }

  const res = await postJson(endpoint, token, requestBody);
  if (res.status !== 204 && (res.status < 200 || res.status >= 300)) {
    throw new Error(`DISPATCH_HTTP_ERROR: ${dispatchMode} to ${infraRepo} returned HTTP ${res.status}: ${res.body}`);
  }

  const githubOutput = (process.env.GITHUB_OUTPUT || '').trim();
  if (githubOutput) {
    fs.appendFileSync(githubOutput, `dispatched=true\ndeclaration_sha256=${sha256}\n`, 'utf8');
  }

  console.log(
    `Dispatched ${SCHEMA_VERSION} for ${declaration.app}@${declaration.version} (${declaration.source_sha}) via ${dispatchMode} to ${infraRepo} (sha256=${sha256})`
  );
}

main().catch((err) => {
  console.error(`::error::${err.message}`);
  process.exit(1);
});