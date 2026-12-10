// scripts/lib/release-declaration.js
// Validates and builds canonical kooker.release-declaration/v1 records per SPEC.md §5.1.
'use strict';

const crypto = require('node:crypto');

const SCHEMA_VERSION = 'kooker.release-declaration/v1';
const VALID_ENVIRONMENTS = new Set(['kooker1-develop', 'kooker2-devmain']);
const APP_RE = /^[a-z0-9-]+$/;
const REPO_RE = /^duikindiesee\/[a-z0-9-]+$/;
const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const SHA40_RE = /^[a-f0-9]{40}$/;
const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const DIGITS_RE = /^[0-9]+$/;
const GHCR_NAME_RE = /^ghcr\.io\/duikindiesee\/[a-z0-9._/-]+$/;
const KUSTOMIZE_PATH_RE = /^manifests\/overlays\/(develop|kooker2)\/[a-z0-9-]+$/;

function assertAllowedKeys(obj, requiredKeys, optionalKeys = [], context = 'object') {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: ${context} must be a JSON object`);
  }
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`DECLARATION_SCHEMA_ERROR: ${context} contains unexpected property '${key}'`);
    }
  }
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
      throw new Error(`DECLARATION_SCHEMA_ERROR: ${context} missing required property '${key}'`);
    }
  }
}

function validateReleaseDeclaration(decl) {
  const rootRequired = [
    'schema_version',
    'environment',
    'app',
    'repository',
    'version',
    'source_sha',
    'publisher_run',
    'image',
    'kustomize_path',
    'ci_evidence',
    'dependencies',
  ];
  assertAllowedKeys(decl, rootRequired, [], 'declaration');

  if (decl.schema_version !== SCHEMA_VERSION) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: schema_version must be '${SCHEMA_VERSION}', got '${decl.schema_version}'`);
  }
  if (!VALID_ENVIRONMENTS.has(decl.environment)) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: invalid environment '${decl.environment}'`);
  }
  if (typeof decl.app !== 'string' || !APP_RE.test(decl.app)) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: invalid app '${decl.app}'`);
  }
  if (typeof decl.repository !== 'string' || !REPO_RE.test(decl.repository)) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: invalid repository '${decl.repository}'`);
  }
  if (typeof decl.version !== 'string' || !SEMVER_RE.test(decl.version)) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: invalid version '${decl.version}'`);
  }
  if (typeof decl.source_sha !== 'string' || !SHA40_RE.test(decl.source_sha)) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: invalid source_sha '${decl.source_sha}'`);
  }

  assertAllowedKeys(decl.publisher_run, ['run_id', 'workflow_ref', 'workflow_sha', 'url'], [], 'publisher_run');
  if (typeof decl.publisher_run.run_id !== 'string' || !DIGITS_RE.test(decl.publisher_run.run_id)) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: invalid publisher_run.run_id '${decl.publisher_run.run_id}'`);
  }
  if (typeof decl.publisher_run.workflow_ref !== 'string' || decl.publisher_run.workflow_ref.length === 0) {
    throw new Error('DECLARATION_SCHEMA_ERROR: publisher_run.workflow_ref must be a non-empty string');
  }
  if (typeof decl.publisher_run.workflow_sha !== 'string' || !SHA40_RE.test(decl.publisher_run.workflow_sha)) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: invalid publisher_run.workflow_sha '${decl.publisher_run.workflow_sha}'`);
  }
  if (typeof decl.publisher_run.url !== 'string' || !/^https:\/\/github\.com\//.test(decl.publisher_run.url)) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: invalid publisher_run.url '${decl.publisher_run.url}'`);
  }

  assertAllowedKeys(decl.image, ['name', 'tag', 'manifest_digest', 'platform_digests', 'oci_labels'], [], 'image');
  if (typeof decl.image.name !== 'string' || !GHCR_NAME_RE.test(decl.image.name)) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: invalid image.name '${decl.image.name}'`);
  }
  if (typeof decl.image.tag !== 'string' || decl.image.tag.length < 1 || decl.image.tag.length > 128) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: invalid image.tag '${decl.image.tag}'`);
  }
  if (typeof decl.image.manifest_digest !== 'string' || !SHA256_RE.test(decl.image.manifest_digest)) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: invalid image.manifest_digest '${decl.image.manifest_digest}'`);
  }

  const pDigests = decl.image.platform_digests;
  if (!pDigests || typeof pDigests !== 'object' || Array.isArray(pDigests)) {
    throw new Error('DECLARATION_SCHEMA_ERROR: image.platform_digests must be an object');
  }
  const pEntries = Object.entries(pDigests);
  if (pEntries.length === 0) {
    throw new Error('DECLARATION_SCHEMA_ERROR: image.platform_digests must have at least one entry');
  }
  for (const [plat, dig] of pEntries) {
    if (!/^[a-z0-9._-]+\/[a-z0-9._/-]+$/.test(plat)) {
      throw new Error(`DECLARATION_SCHEMA_ERROR: invalid platform key '${plat}'`);
    }
    if (typeof dig !== 'string' || !SHA256_RE.test(dig)) {
      throw new Error(`DECLARATION_SCHEMA_ERROR: invalid digest for platform '${plat}'`);
    }
  }

  assertAllowedKeys(
    decl.image.oci_labels,
    ['org.opencontainers.image.revision', 'org.opencontainers.image.version'],
    [],
    'image.oci_labels'
  );
  const labelRev = decl.image.oci_labels['org.opencontainers.image.revision'];
  const labelVer = decl.image.oci_labels['org.opencontainers.image.version'];
  if (typeof labelRev !== 'string' || !SHA40_RE.test(labelRev)) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: invalid org.opencontainers.image.revision '${labelRev}'`);
  }
  if (typeof labelVer !== 'string' || !SEMVER_RE.test(labelVer)) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: invalid org.opencontainers.image.version '${labelVer}'`);
  }
  if (labelRev !== decl.source_sha) {
    throw new Error(`DECLARATION_MISMATCH: oci revision '${labelRev}' !== source_sha '${decl.source_sha}'`);
  }
  if (labelVer !== decl.version) {
    throw new Error(`DECLARATION_MISMATCH: oci version '${labelVer}' !== version '${decl.version}'`);
  }

  if (typeof decl.kustomize_path !== 'string' || !KUSTOMIZE_PATH_RE.test(decl.kustomize_path)) {
    throw new Error(`DECLARATION_SCHEMA_ERROR: invalid kustomize_path '${decl.kustomize_path}'`);
  }
  if (decl.environment === 'kooker1-develop' && !decl.kustomize_path.startsWith('manifests/overlays/develop/')) {
    throw new Error(`DECLARATION_MISMATCH: environment 'kooker1-develop' requires manifests/overlays/develop/* path, got '${decl.kustomize_path}'`);
  }
  if (decl.environment === 'kooker2-devmain' && !decl.kustomize_path.startsWith('manifests/overlays/kooker2/')) {
    throw new Error(`DECLARATION_MISMATCH: environment 'kooker2-devmain' requires manifests/overlays/kooker2/* path, got '${decl.kustomize_path}'`);
  }

  assertAllowedKeys(decl.ci_evidence, ['required_checks_passed', 'skipped_required_checks'], [], 'ci_evidence');
  if (decl.ci_evidence.required_checks_passed !== true) {
    throw new Error('DECLARATION_CI_GATE: ci_evidence.required_checks_passed must be true');
  }
  if (!Array.isArray(decl.ci_evidence.skipped_required_checks) || decl.ci_evidence.skipped_required_checks.length !== 0) {
    throw new Error('DECLARATION_CI_GATE: ci_evidence.skipped_required_checks must be an empty array');
  }

  if (!Array.isArray(decl.dependencies)) {
    throw new Error('DECLARATION_SCHEMA_ERROR: dependencies must be an array');
  }
  for (const dep of decl.dependencies) {
    assertAllowedKeys(dep, ['app', 'min_version'], ['paired_atomic'], 'dependency');
    if (typeof dep.app !== 'string' || !APP_RE.test(dep.app)) {
      throw new Error(`DECLARATION_SCHEMA_ERROR: invalid dependency.app '${dep.app}'`);
    }
    if (typeof dep.min_version !== 'string' || !SEMVER_RE.test(dep.min_version)) {
      throw new Error(`DECLARATION_SCHEMA_ERROR: invalid dependency.min_version '${dep.min_version}'`);
    }
    if (dep.paired_atomic !== undefined && typeof dep.paired_atomic !== 'boolean') {
      throw new Error('DECLARATION_SCHEMA_ERROR: dependency.paired_atomic must be boolean');
    }
  }

  return true;
}

function canonicalizeDeclaration(decl) {
  validateReleaseDeclaration(decl);
  const sortedPlatforms = {};
  for (const k of Object.keys(decl.image.platform_digests).sort()) {
    sortedPlatforms[k] = decl.image.platform_digests[k];
  }
  const normalizedDeps = [...decl.dependencies]
    .map((d) => {
      const out = { app: d.app, min_version: d.min_version };
      if (d.paired_atomic !== undefined) out.paired_atomic = d.paired_atomic;
      return out;
    })
    .sort((a, b) => a.app.localeCompare(b.app));

  const canonical = {
    schema_version: SCHEMA_VERSION,
    environment: decl.environment,
    app: decl.app,
    repository: decl.repository,
    version: decl.version,
    source_sha: decl.source_sha,
    publisher_run: {
      run_id: decl.publisher_run.run_id,
      workflow_ref: decl.publisher_run.workflow_ref,
      workflow_sha: decl.publisher_run.workflow_sha,
      url: decl.publisher_run.url,
    },
    image: {
      name: decl.image.name,
      tag: decl.image.tag,
      manifest_digest: decl.image.manifest_digest,
      platform_digests: sortedPlatforms,
      oci_labels: {
        'org.opencontainers.image.revision': decl.image.oci_labels['org.opencontainers.image.revision'],
        'org.opencontainers.image.version': decl.image.oci_labels['org.opencontainers.image.version'],
      },
    },
    kustomize_path: decl.kustomize_path,
    ci_evidence: {
      required_checks_passed: true,
      skipped_required_checks: [],
    },
    dependencies: normalizedDeps,
  };

  const json = JSON.stringify(canonical);
  const sha256 = crypto.createHash('sha256').update(json, 'utf8').digest('hex');
  return { declaration: canonical, json, sha256 };
}

module.exports = {
  SCHEMA_VERSION,
  VALID_ENVIRONMENTS,
  validateReleaseDeclaration,
  canonicalizeDeclaration,
};