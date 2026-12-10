# Specification 005 — Explicit Release Declaration & OCI Verification Contract

**Status:** ACTIVE  
**Scope:** `gitops-sync.yml` (`release-mode: 'explicit-declaration'`), `verify-ghcr-image.yml`, `verify-ghcr-image-fixtures.yml`, `scripts/verify-source-checkout.sh`, `scripts/lib/oci-verify.js`, `scripts/verify-oci-image.mjs`, `scripts/lib/release-declaration.js`, `scripts/dispatch-release-declaration.mjs`.

## 1. Immutable Source & Build Verification
- Producers migrating to `release-mode: 'explicit-declaration'` trigger releases explicitly with `version` (`MAJOR.MINOR.PATCH`) and `source_sha` (40 lowercase hex chars) rather than auto-bumping on ordinary `main` pushes.
- `scripts/verify-source-checkout.sh` verifies `git rev-parse HEAD == EXPECTED_SOURCE_SHA` and a clean working tree before building container images.
- Built container images MUST embed OCI config labels `org.opencontainers.image.revision == source_sha` and `org.opencontainers.image.version == version`.

## 2. `verify-ghcr-image.yml` & OCI Verification (`scripts/verify-oci-image.mjs`)
- `verify-ghcr-image.yml` validates `image_name`, `tag`, optional `expected_digest`, `expected_platform_digests`, `expected_source_sha`, and `expected_version`, verifies `job.workflow_ref` / `job.workflow_sha`, runs bounded `docker buildx imagetools inspect --format '{{json .}}'`, and validates via `scripts/verify-oci-image.mjs`:
  - **Single-platform OCI manifest:** `manifest_digest` is the canonical manifest digest; `platform_digests` maps `{ "<os>/<arch>": manifest_digest }`.
  - **Multi-arch OCI image index:** `manifest_digest` is the index root digest; `platform_digests` maps every non-attestation platform descriptor `<os>/<arch>` in `manifests[]` to its `sha256:<64-hex>` digest (ignoring `attestation-manifest` / `unknown/unknown` descriptors).
  - **OCI labels:** When `require_oci_labels` is `true` or `expected_source_sha` / `expected_version` are supplied, every platform image config MUST carry valid `org.opencontainers.image.revision` and `org.opencontainers.image.version` matching the declared inputs.
- `verify-ghcr-image-fixtures.yml` replaces retention-vulnerable external service tags with deterministic `kooker-workflows`-owned local OCI Distribution v2 fixtures (`tests/check-verify-ghcr-image.test.cjs`) plus a genuine missing-image negative control (`0.0.0-verify-ghcr-image-fixture-never-published`).

## 3. `kooker.release-declaration/v1` Producer-to-Reconciler Handoff
- Under `release-mode: 'explicit-declaration'`, `gitops-sync.yml` runs `dispatch-declaration` (skipping `sync` so **0** per-app Infra PRs, approvals, or merges occur).
- After verifying OCI manifest digest, `platform_digests`, and OCI labels, `scripts/dispatch-release-declaration.mjs` builds and validates a canonical `kooker.release-declaration/v1` record (`schema_version`, `environment`, `app`, `repository`, `version`, `source_sha`, `publisher_run`, `image`, `kustomize_path`, `ci_evidence`, `dependencies`) and dispatches it to `duikindiesee/kooker-infra`:
  - **`repository_dispatch` (default):** `event_type: "kooker-release-declaration"` with `client_payload: { "schema_version": "kooker.release-declaration/v1", "declaration": <record> }` (kept at 2 top-level `client_payload` keys to respect GitHub's 10-property limit).
  - **`workflow_dispatch`:** targets `aggregate-kooker1-release.yml` on `target_branch` with input `declaration_json` containing the canonical JSON string.

## 4. Verification
- `node tests/check-explicit-release-opt-in.test.cjs`
- `node tests/check-verify-ghcr-image.test.cjs`