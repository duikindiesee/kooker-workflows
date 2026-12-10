# Specifications Index

| ID | Specification | Scope | Status |
|---|---|---|---|
| `001` | [Reusable Workflow Security Contract](001-reusable-workflow-security-contract.md) | Least-privilege `permissions:`, 40-char SHA pinning, `persist-credentials: false`, `env:` binding, strict bash/pwsh, `GITHUB_OUTPUT`/`GITHUB_ENV` hygiene, `actionlint` | ACTIVE |
| `002` | [Swagger & Compliance Gates](002-swagger-and-compliance-gates.md) | `swagger-enforce.yml` (JDK 25 + fail-closed OpenAPI security & Springdoc checks), `jdk25-baseline-guard.yml`, `flyway-lint.yml`, `scripts/lint-migrations.sh` | ACTIVE |
| `003` | [Release & GitOps Sync Contract](003-release-and-gitops-sync-contract.md) | Versioned `release-mode` opt-in, dual-identity PR version bumps, `auto-version.yml`, `gitops-sync.yml` digest binding & CityLife adoption lock, `ghcr-retention.yml`, `neo4j-delta-cache.yml`, `grafana-dashboards.yml` | ACTIVE |
| `004` | [Documentation, Mermaid & Public-Safety Lint Contract](004-documentation-and-safety-lint-contract.md) | `docs-lint.yml`, `docs-lint-self.yml`, standalone `scripts/lint-docs.mjs` (Mermaid 11.17.2 + JSDOM, relative links/anchors, index completeness) & `scripts/public-safety.mjs` | ACTIVE |
| `005` | [Explicit Release Declaration & OCI Verification Contract](005-explicit-release-declaration-contract.md) | `gitops-sync.yml` `explicit-declaration` mode, `kooker.release-declaration/v1` dispatch, `verify-ghcr-image.yml`, `verify-ghcr-image-fixtures.yml`, `scripts/verify-oci-image.mjs`, `scripts/verify-source-checkout.sh` | ACTIVE |