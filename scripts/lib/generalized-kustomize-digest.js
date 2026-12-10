// scripts/lib/generalized-kustomize-digest.js
// Generalized canonical Kustomize digest updater and pre/post render verifier
// supporting any valid manifests/overlays/(develop|kooker2)/<app> target while
// leaving legacy scripts/lib/kustomize-digest.js byte-identical for D01-D25.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
let yaml;
try {
  yaml = require('yaml');
} catch {
  yaml = require(path.resolve(__dirname, '../../tests/node_modules/yaml'));
}

const {
  runKustomizeBuild,
  updateKustomizationFile,
  INTENDED_NAMESPACE,
} = require('./kustomize-digest.js');

function semanticEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!semanticEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    if (keysA[i] !== keysB[i]) return false;
    if (!semanticEqual(a[keysA[i]], b[keysB[i]])) return false;
  }
  return true;
}

function parseAndAnalyzeRenderForTarget(renderedYamlText, expectedImage, expectedDigest, targetMeta) {
  const deploymentName = targetMeta.deploymentName;
  const intendedNamespace = targetMeta.namespace || INTENDED_NAMESPACE;
  const docs = yaml.parseAllDocuments(renderedYamlText);
  let deploymentFound = false;
  const targetIdentities = [];
  const docsByKey = new Map();
  const targetPrefix = `${expectedImage}@`;
  const exactTarget = expectedDigest ? `${expectedImage}@${expectedDigest}` : null;

  for (const doc of docs) {
    if (doc.errors && doc.errors.length > 0) {
      throw new Error(`RENDER_PARSE_ERROR: ${doc.errors[0].message}`);
    }
    const res = doc.toJSON();
    if (!res || typeof res !== 'object') continue;
    const kind = res.kind;
    const metadata = res.metadata || {};
    const name = metadata.name;
    const namespace = typeof metadata.namespace === 'string' && metadata.namespace.length > 0 ? metadata.namespace : null;
    const resourceKey = namespace !== null ? `${kind}/${namespace}/${name}` : `${kind}/${name}`;
    if (docsByKey.has(resourceKey)) {
      throw new Error(`RENDER_DUPLICATE_RESOURCE: Duplicate resource found in rendered output: '${resourceKey}'`);
    }
    docsByKey.set(resourceKey, res);

    if (kind === 'Deployment' && name === deploymentName) {
      if (namespace === null) {
        throw new Error(`RENDER_INTENDED_NAMESPACE_MISSING: Deployment '${name}' missing namespace '${intendedNamespace}'`);
      }
      if (namespace !== intendedNamespace) {
        throw new Error(`RENDER_INTENDED_NAMESPACE_MISMATCH: Deployment '${name}' has namespace '${namespace}', expected '${intendedNamespace}'`);
      }
      deploymentFound = true;
    }

    const podSpecs = [];
    if (res.spec && res.spec.template && res.spec.template.spec) podSpecs.push(res.spec.template.spec);
    if (res.spec && res.spec.jobTemplate && res.spec.jobTemplate.spec && res.spec.jobTemplate.spec.template && res.spec.jobTemplate.spec.template.spec) {
      podSpecs.push(res.spec.jobTemplate.spec.template.spec);
    }
    if (res.spec && Array.isArray(res.spec.containers)) podSpecs.push(res.spec);

    for (const spec of podSpecs) {
      for (const field of ['containers', 'initContainers']) {
        const list = spec[field];
        if (!list) continue;
        if (!Array.isArray(list)) throw new Error(`RENDER_MALFORMED_PODSPEC: '${resourceKey}' field '${field}' is not an array`);
        for (const c of list) {
          if (!c || typeof c !== 'object' || typeof c.name !== 'string') {
            throw new Error(`RENDER_MALFORMED_CONTAINER: '${resourceKey}' contains malformed container`);
          }
          const img = c.image || '';
          const isExactTarget = exactTarget !== null && img === exactTarget;
          const isTargetBase = img === expectedImage || img.startsWith(`${expectedImage}:`) || img.startsWith(targetPrefix);
          if (expectedDigest !== null) {
            if (isExactTarget) {
              targetIdentities.push({ resourceKey, field, containerName: c.name, image: img });
            } else if (img.startsWith(targetPrefix) || img === expectedImage || img.startsWith(`${expectedImage}:`)) {
              throw new Error(`RENDER_UNEXPECTED_TARGET: '${resourceKey}' container '${c.name}' has image '${img}', expected '${exactTarget}'`);
            }
          } else if (isTargetBase) {
            targetIdentities.push({ resourceKey, field, containerName: c.name, image: img });
          }
        }
      }
    }
  }
  return { deploymentFound, targetIdentities, docsByKey };
}

function inspectRenderedDocumentsForTarget(renderedYamlText, expectedImage, expectedDigest, preRenderContext, targetMeta) {
  const analysis = parseAndAnalyzeRenderForTarget(renderedYamlText, expectedImage, expectedDigest, targetMeta);
  const { deploymentFound, targetIdentities: postTargets, docsByKey: postDocsByKey } = analysis;
  const intendedResourceKey = `Deployment/${targetMeta.namespace || INTENDED_NAMESPACE}/${targetMeta.deploymentName}`;
  if (!deploymentFound) {
    throw new Error(`RENDER_MISSING_WORKLOAD: Expected Deployment '${targetMeta.deploymentName}' not found`);
  }
  const matchingTargets = postTargets.filter((t) => t.resourceKey === intendedResourceKey);
  if (matchingTargets.length === 0 || !matchingTargets.some((t) => t.containerName === targetMeta.containerName)) {
    throw new Error(`RENDER_MISSING_CONTAINER: Expected container '${targetMeta.containerName}' not found with target image`);
  }
  if (preRenderContext) {
    const { expectedTargetIdentities, preDocsByKey } = preRenderContext;
    if (postTargets.length !== expectedTargetIdentities.length) {
      throw new Error(`RENDER_IDENTITY_SET_MISMATCH: expected ${expectedTargetIdentities.length} targets, got ${postTargets.length}`);
    }
    for (const [resKey, preDoc] of preDocsByKey) {
      const postDoc = postDocsByKey.get(resKey);
      if (!postDoc) throw new Error(`RENDER_UNRELATED_MUTATION: Resource '${resKey}' missing in post-render`);
      const mask = (doc, targets) => {
        const cloned = JSON.parse(JSON.stringify(doc));
        const names = new Set(targets.map((t) => `${t.field}:${t.containerName}`));
        const specs = [];
        if (cloned.spec && cloned.spec.template && cloned.spec.template.spec) specs.push(cloned.spec.template.spec);
        if (cloned.spec && cloned.spec.jobTemplate && cloned.spec.jobTemplate.spec && cloned.spec.jobTemplate.spec.template && cloned.spec.jobTemplate.spec.template.spec) {
          specs.push(cloned.spec.jobTemplate.spec.template.spec);
        }
        if (cloned.spec && Array.isArray(cloned.spec.containers)) specs.push(cloned.spec);
        for (const ps of specs) {
          for (const field of ['containers', 'initContainers']) {
            if (Array.isArray(ps[field])) {
              for (const c of ps[field]) {
                if (c && names.has(`${field}:${c.name}`)) c.image = '__MASKED__';
              }
            }
          }
        }
        return cloned;
      };
      const resTargets = expectedTargetIdentities.filter((t) => t.resourceKey === resKey);
      if (!semanticEqual(mask(preDoc, resTargets), mask(postDoc, resTargets))) {
        throw new Error(`RENDER_UNRELATED_MUTATION: Resource '${resKey}' semantically mutated`);
      }
    }
    for (const [resKey] of postDocsByKey) {
      if (!preDocsByKey.has(resKey)) throw new Error(`RENDER_UNRELATED_MUTATION: Unexpected new resource '${resKey}'`);
    }
  }
  return {
    matchingDeploymentFound: deploymentFound,
    matchingContainerCount: matchingTargets.length,
    targetContainerCount: postTargets.length,
    targetIdentities: postTargets,
  };
}

function executeGeneralizedDigestUpdate({
  imageName,
  kustomizePath,
  newDigest,
  infraDir,
  deploymentName,
  containerName,
  namespace = INTENDED_NAMESPACE,
}) {
  if (!/^ghcr\.io\/[a-z0-9_.-]+\/[a-z0-9_./-]+$/.test(imageName || '')) {
    throw new Error(`DIGEST_CONTRACT_ERROR: image_name '${imageName}' must be a valid ghcr.io image path`);
  }
  if (!/^manifests\/overlays\/(develop|kooker2)\/[a-z0-9-]+$/.test(kustomizePath || '')) {
    throw new Error(`DIGEST_CONTRACT_ERROR: kustomize_path '${kustomizePath}' must match manifests/overlays/(develop|kooker2)/<app>`);
  }
  if (!/^sha256:[a-f0-9]{64}$/.test(newDigest || '')) {
    throw new Error(`DIGEST_CONTRACT_ERROR: new_digest '${newDigest}' is not a valid lowercase sha256:64hex digest`);
  }
  const derivedApp = path.posix.basename(kustomizePath);
  const targetMeta = {
    deploymentName: deploymentName || derivedApp,
    containerName: containerName || derivedApp,
    namespace: namespace || INTENDED_NAMESPACE,
  };
  const realInfra = fs.realpathSync(infraDir);
  const targetDir = path.resolve(infraDir, kustomizePath);
  const rel = path.relative(infraDir, targetDir);
  let cur = infraDir;
  for (const seg of rel.split(path.sep)) {
    if (!seg || seg === '.') continue;
    cur = path.join(cur, seg);
    if (fs.lstatSync(cur).isSymbolicLink()) throw new Error(`PATH_TRAVERSAL_ERROR: Symlink in path '${cur}'`);
  }
  const realTarget = fs.realpathSync(targetDir);
  const expectedCanonical = path.join(realInfra, ...rel.split(path.sep).filter((s) => s && s !== '.'));
  if (realTarget !== expectedCanonical) throw new Error('PATH_TRAVERSAL_ERROR: target escapes infra root');

  let kustomizationFile = path.join(targetDir, 'kustomization.yaml');
  if (!fs.existsSync(kustomizationFile)) kustomizationFile = path.join(targetDir, 'kustomization.yml');
  if (!fs.existsSync(kustomizationFile)) kustomizationFile = path.join(targetDir, 'Kustomization');
  if (!fs.existsSync(kustomizationFile)) throw new Error(`KUSTOMIZATION_NOT_FOUND: ${targetDir}`);
  if (fs.lstatSync(kustomizationFile).isSymbolicLink()) throw new Error('PATH_TRAVERSAL_ERROR: symlink kustomization');

  const preRender = runKustomizeBuild(targetDir);
  const preAnalysis = parseAndAnalyzeRenderForTarget(preRender, imageName, null, targetMeta);
  if (!preAnalysis.deploymentFound || preAnalysis.targetIdentities.length === 0) {
    throw new Error(`PRE_RENDER_MISSING_DEPLOYMENT: Missing '${targetMeta.deploymentName}' or target '${imageName}'`);
  }
  const preRenderContext = {
    expectedTargetIdentities: preAnalysis.targetIdentities,
    preDocsByKey: preAnalysis.docsByKey,
  };
  const backup = new Map();
  for (const entry of fs.readdirSync(targetDir)) {
    const p = path.join(targetDir, entry);
    const st = fs.statSync(p);
    if (st.isFile()) backup.set(p, { content: fs.readFileSync(p), mode: st.mode });
  }
  try {
    updateKustomizationFile(kustomizationFile, imageName, newDigest);
    const postRender = runKustomizeBuild(targetDir);
    const inspectionResult = inspectRenderedDocumentsForTarget(postRender, imageName, newDigest, preRenderContext, targetMeta);
    return { success: true, targetDir, kustomizationFile, renderedOutput: postRender, inspectionResult };
  } catch (err) {
    for (const [p, b] of backup) {
      fs.writeFileSync(p, b.content);
      fs.chmodSync(p, b.mode);
    }
    throw err;
  }
}

module.exports = {
  inspectRenderedDocumentsForTarget,
  executeGeneralizedDigestUpdate,
};