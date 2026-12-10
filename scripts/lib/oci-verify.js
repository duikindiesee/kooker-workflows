// scripts/lib/oci-verify.js
// Canonical OCI image manifest, platform digest, and label verification.
// Supports `docker buildx imagetools inspect --format '{{json .}}'` JSON output
// as well as direct OCI Distribution v2 HTTP inspection for loopback fixtures.
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { URL } = require('node:url');

const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const SHA40_RE = /^[a-f0-9]{40}$/;
const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const GHCR_IMAGE_RE = /^ghcr\.io\/[a-z0-9_.-]+\/[a-z0-9_./-]+$/;
const LOOPBACK_IMAGE_RE = /^(?:127\.0\.0\.1|localhost):[0-9]{1,5}\/[a-z0-9_.-]+\/[a-z0-9_./-]+$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

function validateOciInputs({
  imageName,
  tag,
  expectedDigest = '',
  expectedPlatformDigests = null,
  expectedSourceSha = '',
  expectedVersion = '',
  allowLoopbackRegistry = false,
}) {
  if (typeof imageName !== 'string' || !imageName) {
    throw new Error('OCI_INPUT_ERROR: image_name is required');
  }
  const isGhcr = GHCR_IMAGE_RE.test(imageName);
  const isLoopback = allowLoopbackRegistry && LOOPBACK_IMAGE_RE.test(imageName);
  if (!isGhcr && !isLoopback) {
    throw new Error(`OCI_INPUT_ERROR: image_name '${imageName}' must be a valid lowercase ghcr.io image path`);
  }
  if (typeof tag !== 'string' || !TAG_RE.test(tag)) {
    throw new Error(`OCI_INPUT_ERROR: tag '${tag}' is not a valid OCI tag`);
  }
  if (expectedDigest && !SHA256_RE.test(expectedDigest)) {
    throw new Error(`OCI_INPUT_ERROR: expected_digest '${expectedDigest}' must match sha256:<64-hex>`);
  }
  if (expectedSourceSha && !SHA40_RE.test(expectedSourceSha)) {
    throw new Error(`OCI_INPUT_ERROR: expected_source_sha '${expectedSourceSha}' must be 40 lowercase hex characters`);
  }
  if (expectedVersion && !SEMVER_RE.test(expectedVersion)) {
    throw new Error(`OCI_INPUT_ERROR: expected_version '${expectedVersion}' must match MAJOR.MINOR.PATCH`);
  }

  let parsedPlatforms = null;
  if (expectedPlatformDigests !== null && expectedPlatformDigests !== undefined && expectedPlatformDigests !== '') {
    if (typeof expectedPlatformDigests === 'string') {
      try {
        parsedPlatforms = JSON.parse(expectedPlatformDigests);
      } catch {
        throw new Error('OCI_INPUT_ERROR: expected_platform_digests is not valid JSON');
      }
    } else {
      parsedPlatforms = expectedPlatformDigests;
    }
    if (!parsedPlatforms || typeof parsedPlatforms !== 'object' || Array.isArray(parsedPlatforms)) {
      throw new Error('OCI_INPUT_ERROR: expected_platform_digests must be a JSON object');
    }
    const keys = Object.keys(parsedPlatforms);
    if (keys.length === 0) {
      throw new Error('OCI_INPUT_ERROR: expected_platform_digests must contain at least one platform entry');
    }
    for (const [platform, digest] of Object.entries(parsedPlatforms)) {
      if (!/^[a-z0-9._-]+\/[a-z0-9._/-]+$/.test(platform)) {
        throw new Error(`OCI_INPUT_ERROR: invalid platform key '${platform}'`);
      }
      if (typeof digest !== 'string' || !SHA256_RE.test(digest)) {
        throw new Error(`OCI_INPUT_ERROR: invalid digest for platform '${platform}'`);
      }
    }
  }

  return {
    imageName,
    tag,
    reference: `${imageName}:${tag}`,
    expectedDigest,
    expectedPlatformDigests: parsedPlatforms,
    expectedSourceSha,
    expectedVersion,
  };
}

function getPlatformKey(platform) {
  if (!platform || typeof platform.os !== 'string' || typeof platform.architecture !== 'string') {
    return null;
  }
  if (!platform.os || !platform.architecture) {
    return null;
  }
  if (platform.variant && typeof platform.variant === 'string') {
    return `${platform.os}/${platform.architecture}/${platform.variant}`;
  }
  return `${platform.os}/${platform.architecture}`;
}

function isAttestationDescriptor(desc) {
  if (!desc || typeof desc !== 'object') return false;
  const annotations = desc.annotations && typeof desc.annotations === 'object' ? desc.annotations : {};
  if (annotations['vnd.docker.reference.type'] === 'attestation-manifest') {
    return true;
  }
  const p = desc.platform;
  if (p && (p.os === 'unknown' || p.architecture === 'unknown')) {
    return true;
  }
  return false;
}

function extractLabels(imageConfigObj) {
  if (!imageConfigObj || typeof imageConfigObj !== 'object' || Array.isArray(imageConfigObj)) {
    return null;
  }
  const cfg = imageConfigObj.config;
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    return {};
  }
  const labels = cfg.Labels || cfg.labels || {};
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) {
    return {};
  }
  return labels;
}

function verifyInspectedPayload(rawInspect, options = {}) {
  const {
    expectedDigest = '',
    expectedPlatformDigests = null,
    expectedSourceSha = '',
    expectedVersion = '',
    requireOciLabels = false,
  } = options;

  let parsed;
  if (typeof rawInspect === 'string') {
    const trimmed = rawInspect.trim();
    if (!trimmed) {
      throw new Error('OCI_INSPECT_EMPTY: Registry inspection output is empty');
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('OCI_INSPECT_MALFORMED: Registry inspection output is not valid JSON');
    }
  } else {
    parsed = rawInspect;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('OCI_INSPECT_MALFORMED: Registry inspection output must be a JSON object');
  }

  const manifest = parsed.manifest || parsed.Manifest;
  const image = parsed.image || parsed.Image;

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('OCI_MANIFEST_MISSING: Registry inspection output missing manifest object');
  }
  if (typeof manifest.digest !== 'string' || !SHA256_RE.test(manifest.digest)) {
    throw new Error('OCI_MANIFEST_DIGEST_INVALID: Registry manifest missing valid sha256 digest');
  }

  const manifestDigest = manifest.digest;
  if (expectedDigest && manifestDigest !== expectedDigest) {
    throw new Error(`OCI_MANIFEST_DIGEST_MISMATCH: expected '${expectedDigest}', got '${manifestDigest}'`);
  }

  const platformDigests = {};
  const labelSets = [];

  if (Array.isArray(manifest.manifests) && manifest.manifests.length > 0) {
    const realDescriptors = manifest.manifests.filter((d) => !isAttestationDescriptor(d));
    if (realDescriptors.length === 0) {
      throw new Error('OCI_INDEX_EMPTY: Multi-arch index contains zero non-attestation platform manifests');
    }
    if (!image || typeof image !== 'object' || Array.isArray(image)) {
      throw new Error('OCI_IMAGE_CONFIG_MISSING: Multi-arch inspection output missing per-platform image configs');
    }

    for (const desc of realDescriptors) {
      if (typeof desc.digest !== 'string' || !SHA256_RE.test(desc.digest)) {
        throw new Error('OCI_PLATFORM_DIGEST_INVALID: Multi-arch descriptor missing valid sha256 digest');
      }
      const pKey = getPlatformKey(desc.platform);
      if (!pKey) {
        throw new Error(`OCI_PLATFORM_INVALID: Multi-arch descriptor '${desc.digest}' missing os/architecture`);
      }
      if (Object.prototype.hasOwnProperty.call(platformDigests, pKey)) {
        if (platformDigests[pKey] !== desc.digest) {
          throw new Error(`OCI_PLATFORM_DUPLICATE: Conflicting descriptors for platform '${pKey}'`);
        }
        continue;
      }
      platformDigests[pKey] = desc.digest;

      const platImg = image[pKey];
      if (!platImg || typeof platImg !== 'object') {
        throw new Error(`OCI_IMAGE_CONFIG_MISSING: Missing inspected image config for platform '${pKey}'`);
      }
      const labels = extractLabels(platImg);
      if (labels === null) {
        throw new Error(`OCI_IMAGE_CONFIG_INVALID: Malformed image config for platform '${pKey}'`);
      }
      labelSets.push({ platform: pKey, labels });
    }
  } else {
    if (!image || typeof image !== 'object' || Array.isArray(image)) {
      throw new Error('OCI_IMAGE_CONFIG_MISSING: Single-platform inspection output missing image config');
    }
    const pKey = getPlatformKey({ os: image.os, architecture: image.architecture, variant: image.variant });
    if (!pKey) {
      throw new Error('OCI_PLATFORM_INVALID: Single-platform image config missing os/architecture');
    }
    platformDigests[pKey] = manifestDigest;
    const labels = extractLabels(image);
    if (labels === null) {
      throw new Error('OCI_IMAGE_CONFIG_INVALID: Malformed image config');
    }
    labelSets.push({ platform: pKey, labels });
  }

  if (expectedPlatformDigests) {
    const expectedKeys = Object.keys(expectedPlatformDigests).sort();
    const actualKeys = Object.keys(platformDigests).sort();
    if (expectedKeys.length !== actualKeys.length || expectedKeys.some((k, idx) => k !== actualKeys[idx])) {
      throw new Error(
        `OCI_PLATFORM_DIGEST_MISMATCH: platform key mismatch (expected [${expectedKeys.join(', ')}], got [${actualKeys.join(', ')}])`
      );
    }
    for (const k of expectedKeys) {
      if (platformDigests[k] !== expectedPlatformDigests[k]) {
        throw new Error(
          `OCI_PLATFORM_DIGEST_MISMATCH: digest mismatch for '${k}' (expected '${expectedPlatformDigests[k]}', got '${platformDigests[k]}')`
        );
      }
    }
  }

  const effectiveRequireLabels = requireOciLabels || Boolean(expectedSourceSha) || Boolean(expectedVersion);
  let agreedRevision = null;
  let agreedVersion = null;

  for (const { platform, labels } of labelSets) {
    const rev = labels['org.opencontainers.image.revision'];
    const ver = labels['org.opencontainers.image.version'];

    if (effectiveRequireLabels) {
      if (typeof rev !== 'string' || !SHA40_RE.test(rev)) {
        throw new Error(
          `OCI_LABEL_MISSING: Platform '${platform}' missing valid 'org.opencontainers.image.revision' (40-hex)`
        );
      }
      if (typeof ver !== 'string' || !SEMVER_RE.test(ver)) {
        throw new Error(
          `OCI_LABEL_MISSING: Platform '${platform}' missing valid 'org.opencontainers.image.version' (MAJOR.MINOR.PATCH)`
        );
      }
    }

    if (expectedSourceSha && rev !== expectedSourceSha) {
      throw new Error(
        `OCI_LABEL_MISMATCH: Platform '${platform}' org.opencontainers.image.revision='${rev}' does not match expected source_sha='${expectedSourceSha}'`
      );
    }
    if (expectedVersion && ver !== expectedVersion) {
      throw new Error(
        `OCI_LABEL_MISMATCH: Platform '${platform}' org.opencontainers.image.version='${ver}' does not match expected version='${expectedVersion}'`
      );
    }

    if (agreedRevision === null) {
      agreedRevision = rev || '';
    } else if (rev && agreedRevision && rev !== agreedRevision) {
      throw new Error(`OCI_LABEL_CONFLICT: Platform '${platform}' revision '${rev}' conflicts with '${agreedRevision}'`);
    }

    if (agreedVersion === null) {
      agreedVersion = ver || '';
    } else if (ver && agreedVersion && ver !== agreedVersion) {
      throw new Error(`OCI_LABEL_CONFLICT: Platform '${platform}' version '${ver}' conflicts with '${agreedVersion}'`);
    }
  }

  const sortedPlatformDigests = {};
  for (const k of Object.keys(platformDigests).sort()) {
    sortedPlatformDigests[k] = platformDigests[k];
  }

  return {
    manifest_digest: manifestDigest,
    platform_digests: sortedPlatformDigests,
    oci_labels: {
      'org.opencontainers.image.revision': agreedRevision || '',
      'org.opencontainers.image.version': agreedVersion || '',
    },
  };
}

function httpGetJson(urlStr, headers = {}, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(urlStr);
    const transport = parsedUrl.protocol === 'http:' ? http : https;
    const req = transport.request(
      {
        method: 'GET',
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'http:' ? 80 : 443),
        path: parsedUrl.pathname + parsedUrl.search,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (Buffer.byteLength(body, 'utf8') > 1024 * 1024) {
            req.destroy(new Error('OCI_HTTP_OVERSIZE: Registry response exceeded 1MB'));
          }
        });
        res.on('end', () => {
          resolve({ status: res.statusCode, headers: res.headers, body });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('OCI_HTTP_TIMEOUT: Registry request timed out')));
    req.on('error', reject);
    req.end();
  });
}

async function inspectLoopbackRegistryHttp(imageName, tag) {
  const slashIdx = imageName.indexOf('/');
  const hostPort = imageName.slice(0, slashIdx);
  const repo = imageName.slice(slashIdx + 1);
  const hostOnly = hostPort.split(':')[0];
  if (hostOnly !== '127.0.0.1' && hostOnly !== 'localhost') {
    throw new Error(`OCI_HTTP_FORBIDDEN: Direct HTTP OCI inspection is restricted to loopback hosts, got '${hostPort}'`);
  }

  const baseUrl = `http://${hostPort}`;
  const acceptHeaders = {
    Accept: [
      'application/vnd.oci.image.index.v1+json',
      'application/vnd.docker.distribution.manifest.list.v2+json',
      'application/vnd.oci.image.manifest.v1+json',
      'application/vnd.docker.distribution.manifest.v2+json',
    ].join(', '),
  };

  const manifestRes = await httpGetJson(`${baseUrl}/v2/${repo}/manifests/${encodeURIComponent(tag)}`, acceptHeaders);
  if (manifestRes.status < 200 || manifestRes.status >= 300) {
    throw new Error(`OCI_NOT_FOUND: Registry returned HTTP ${manifestRes.status} for ${imageName}:${tag}`);
  }

  const rootDigest = manifestRes.headers['docker-content-digest'];
  if (typeof rootDigest !== 'string' || !SHA256_RE.test(rootDigest)) {
    throw new Error('OCI_HEADER_MISSING: Registry response missing valid Docker-Content-Digest');
  }

  const manifest = JSON.parse(manifestRes.body);
  manifest.digest = rootDigest;

  if (Array.isArray(manifest.manifests) && manifest.manifests.length > 0) {
    const imageMap = {};
    for (const desc of manifest.manifests) {
      if (isAttestationDescriptor(desc)) continue;
      const pKey = getPlatformKey(desc.platform);
      if (!pKey) continue;
      const childRes = await httpGetJson(`${baseUrl}/v2/${repo}/manifests/${desc.digest}`, acceptHeaders);
      if (childRes.status < 200 || childRes.status >= 300) {
        throw new Error(`OCI_CHILD_NOT_FOUND: Registry returned HTTP ${childRes.status} for child manifest ${desc.digest}`);
      }
      const childManifest = JSON.parse(childRes.body);
      const cfgDigest = childManifest.config && childManifest.config.digest;
      if (!cfgDigest || !SHA256_RE.test(cfgDigest)) {
        throw new Error(`OCI_CONFIG_MISSING: Child manifest ${desc.digest} missing config digest`);
      }
      const cfgRes = await httpGetJson(`${baseUrl}/v2/${repo}/blobs/${cfgDigest}`);
      if (cfgRes.status < 200 || cfgRes.status >= 300) {
        throw new Error(`OCI_CONFIG_NOT_FOUND: Registry returned HTTP ${cfgRes.status} for config blob ${cfgDigest}`);
      }
      imageMap[pKey] = JSON.parse(cfgRes.body);
    }
    return { name: `${imageName}:${tag}`, manifest, image: imageMap };
  }

  const cfgDigest = manifest.config && manifest.config.digest;
  if (!cfgDigest || !SHA256_RE.test(cfgDigest)) {
    throw new Error('OCI_CONFIG_MISSING: Single-platform manifest missing config digest');
  }
  const cfgRes = await httpGetJson(`${baseUrl}/v2/${repo}/blobs/${cfgDigest}`);
  if (cfgRes.status < 200 || cfgRes.status >= 300) {
    throw new Error(`OCI_CONFIG_NOT_FOUND: Registry returned HTTP ${cfgRes.status} for config blob ${cfgDigest}`);
  }
  return { name: `${imageName}:${tag}`, manifest, image: JSON.parse(cfgRes.body) };
}

function readInspectFile(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

module.exports = {
  SHA256_RE,
  SHA40_RE,
  SEMVER_RE,
  validateOciInputs,
  verifyInspectedPayload,
  inspectLoopbackRegistryHttp,
  readInspectFile,
  isAttestationDescriptor,
  getPlatformKey,
};