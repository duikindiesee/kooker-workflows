# Specification 004 — Documentation, Mermaid & Public-Safety Lint Contract

**Status:** ACTIVE  
**Scope:** `.github/workflows/docs-lint.yml`, `.github/workflows/docs-lint-self.yml`, `scripts/lint-docs.mjs`, `scripts/public-safety.mjs`, and `tests/check-docs-lint.test.cjs`.

## 1. Component & Isolation Architecture

Non-Node repositories (Java/Spring, Python, IaC/Markdown-only) MUST NOT be polluted with stray `package.json`, `package-lock.json`, or `node_modules/` directories. `docs-lint.yml` isolates both the shared scripts and external rendering dependencies (`mermaid@11.17.2` + `jsdom`) inside `RUNNER_TEMP`.

```mermaid
flowchart TB
  subgraph Callers["Calling Repositories"]
    NODE_REPO["Node Repos with package.json<br/>(npm run validate / public-safety)"]
    NON_NODE_REPO["Non-Node Repos: Java, Python, IaC<br/>(zero root package.json)"]
  end

  subgraph Workflows["kooker-workflows (.github/workflows)"]
    DOCS_LINT["docs-lint.yml<br/>(workflow_call reusable gate)"]
    SELF_LINT["docs-lint-self.yml<br/>(PR & Push Self-Verification)"]
  end

  subgraph Isolation["Isolated Runner Workspace (RUNNER_TEMP)"]
    CALLER_CHK["Checkout Caller Repo<br/>(persist-credentials: false)"]
    WF_CHK["Sparse Checkout scripts/lint-docs.mjs<br/>and scripts/public-safety.mjs"]
    DEPS["External Deps: $RUNNER_TEMP/docs-lint-*/deps<br/>(mermaid@11.17.2 + jsdom, --ignore-scripts)"]
  end

  subgraph Checks["Enforced Gates (Fail-Closed)"]
    C_MERMAID["Mermaid 11.17.2 + JSDOM<br/>(strict parse & render)"]
    C_LINKS["Relative Links, Anchors<br/>& Forbidden URI Check"]
    C_INDEX["docs/README.md &<br/>docs/specs/README.md Index Check"]
    C_SAFETY["Public-Safety Scan<br/>(IPs, paths, .local, secrets)"]
  end

  NODE_REPO -->|"workflow_call @<40-char-sha>"| DOCS_LINT
  NON_NODE_REPO -->|"workflow_call @<40-char-sha>"| DOCS_LINT
  SELF_LINT -->|"uses: ./.github/workflows/docs-lint.yml"| DOCS_LINT

  DOCS_LINT --> CALLER_CHK
  DOCS_LINT --> WF_CHK
  DOCS_LINT --> DEPS

  CALLER_CHK --> C_MERMAID
  WF_CHK --> C_MERMAID
  DEPS -->|"DOCS_LINT_NODE_MODULES"| C_MERMAID

  CALLER_CHK --> C_LINKS
  CALLER_CHK --> C_INDEX
  CALLER_CHK --> C_SAFETY
```

## 2. Execution Sequence (`docs-lint.yml` & `docs-lint-self.yml`)

```mermaid
sequenceDiagram
  autonumber
  participant Caller as Caller Repository PR / Push
  participant WF as docs-lint.yml (workflow_call)
  participant Temp as RUNNER_TEMP/docs-lint-XXXXXX
  participant Lint as scripts/lint-docs.mjs
  participant Safety as scripts/public-safety.mjs

  Caller->>WF: Trigger workflow_call(node-version, check-* flags)
  WF->>WF: Bind inputs via env: & validate node-version / workflows-ref / exclude-paths
  WF->>WF: Checkout caller repo (persist-credentials: false)
  opt caller != duikindiesee/kooker-workflows or workflows-ref set
    WF->>WF: Sparse-checkout scripts/ from kooker-workflows into .kooker-workflows-docs-lint
  end
  WF->>Temp: Copy scripts/ to $LINT_TMP/scripts/ & remove .kooker-workflows-docs-lint
  opt check-mermaid == true
    WF->>Temp: npm install --no-save --no-package-lock --ignore-scripts mermaid@11.17.2 jsdom
  end
  alt check-mermaid or check-links or check-indexes enabled
    WF->>Lint: Run node $LINT_TMP/scripts/lint-docs.mjs --root $PWD
    Lint->>Lint: Parse & render every mermaid block (securityLevel strict)
    Lint->>Lint: Verify relative links, GitHub heading slugs, reject file:// & OS paths
    Lint->>Lint: Verify docs/README.md & docs/specs/README.md index coverage
    Lint-->>WF: Exit 0 on pass or Exit 1 fail-closed with file:line errors
  end
  alt check-public-safety enabled
    WF->>Safety: Run node $LINT_TMP/scripts/public-safety.mjs --root $PWD
    Safety->>Safety: Scan tracked & non-ignored files for RFC1918 IPs, private paths, .local domains, secrets
    Safety-->>WF: Exit 0 on pass or Exit 1 fail-closed
  end
  opt run-repo-validate == true and package.json exists
    WF->>Caller: Run npm run validate and npm run public-safety
  end
  WF->>Temp: Always clean up $LINT_TMP (prefix-guarded rm -rf)
```

## 3. Reusable Workflow Contract (`docs-lint.yml`)

- **Trigger:** `workflow_call` with optional inputs:
  - `node-version` (string, default `'22'`; validated against `^(20|22|24|[2-9][0-9])$`)
  - `check-mermaid` (boolean, default `true`)
  - `check-links` (boolean, default `true`)
  - `check-indexes` (boolean, default `true`)
  - `check-public-safety` (boolean, default `true`)
  - `run-repo-validate` (boolean, default `false`)
  - `exclude-paths` (string, default `''`; rejects newlines and `..`)
  - `workflows-ref` (string, default `''`; validated ref string, defaults to `'devmain'` because `github.workflow_sha` in `workflow_call` resolves to the caller repository's SHA)
- **Security:** Top-level `permissions: {}`, job `permissions: { contents: read }`, `FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: true`, 40-char SHA-pinned `actions/checkout` (`persist-credentials: false`) and `actions/setup-node`, `env:` input binding, `set -euo pipefail`, and `if: always()` temp cleanup.
- **Runner:** Executes on GitHub-hosted `ubuntu-latest` with isolated `RUNNER_TEMP` script and dependency staging so non-Node repositories remain clean.
- **Self-Test Caller (`.github/workflows/docs-lint-self.yml`):** Triggers on `push: branches: ["**"]` and `pull_request:`, calling `./.github/workflows/docs-lint.yml` with `permissions: { contents: read }` so PRs in `kooker-workflows` exercise the PR's own workflow and scripts directly.

## 4. Standalone Scripts Contract

### 4.1 `scripts/lint-docs.mjs`
- **Root & Dependency Resolution:** Resolves target root via `--root <dir>`, `DOCS_LINT_ROOT`, or `process.cwd()` (never relative to `import.meta.url`). Resolves `mermaid/package.json` (`dist/mermaid.core.mjs`) and `jsdom` via `--node-modules`, `DOCS_LINT_NODE_MODULES`, `MERMAID_NODE_MODULES`, `NODE_PATH`, or `<root>/node_modules`.
- **Flags & Environment Variables:** Supports `--no-mermaid` (`CHECK_MERMAID=false`), `--no-links` (`CHECK_LINKS=false`), `--no-indexes` (`CHECK_INDEXES=false`), `--require-mermaid` (`DOCS_LINT_REQUIRE_MERMAID=true` or `CI=true`), and `--exclude <comma-list>` (`EXCLUDE_PATHS` / `DOCS_LINT_EXCLUDE`).
- **Mermaid 11.17.2 + JSDOM Strict Mode:** Creates a JSDOM instance, binds DOM globals (`window`, `document`, `DOMParser`, `XMLSerializer`, `Element`, `HTMLElement`, `SVGElement`, `DocumentFragment`, `Node`, `getComputedStyle`, `CSSStyleSheet` — without overwriting Node's read-only `globalThis.navigator`) *before* dynamically importing `mermaid`, shims `SVGElement.prototype.getBBox` and `getComputedTextLength`, initializes `mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' })`, and runs both `mermaid.parse(code)` and `mermaid.render(id, code)` on every ` ```mermaid ` fenced block.
- **Links & GitHub Heading Anchors:** Strips fenced code blocks and inline code spans; inspects `[text](target)` and `![alt](target)` (ignoring prose annotations like `[Tag] (Priority: P1)` with whitespace between `]` and `(`); ignores `http(s)://`, `mailto:`, `tel:`, and `data:`; rejects `file://` URIs, OS-absolute paths, root escapes (`../` outside repo), missing files, and missing `#slug` anchors (GitHub slugification with `-1`/`-2` duplicate suffixing).
- **Index Completeness:** Verifies `docs/README.md` covers all `.md` files under `docs/` (excluding `docs/README.md`, and delegating `docs/specs/*` to `docs/specs/README.md` when linked and complete), and verifies `docs/specs/README.md` covers all specs under `docs/specs/`.

### 4.2 `scripts/public-safety.mjs`
- **Root & File Discovery:** Resolves root via `--root <dir>`, `DOCS_LINT_ROOT`, or `process.cwd()`; supports `--exclude <comma-list>`. Enumerates tracked and untracked non-ignored files via `git ls-files -z --cached --others --exclude-standard` (with recursive directory fallback skipping `.git` and `node_modules`), skipping binary files (`\0`) and detector self-files (`scripts/public-safety.mjs`, `tests/check-workflow-security.test.cjs`).
- **Enforced Prohibitions:** Rejects RFC1918 IPv4 addresses, macOS `/Users/<name>/` and non-bot Linux `/home/<name>/` paths, private Windows workspace paths (single-backslash, JS/JSON-escaped double-backslash, and forward-slash forms), non-reserved `*.local` domains (explicitly allowing `*.svc.cluster.local`, `*.cluster.local`, `.env.local`, `localhost.localdomain`, `*.localhost`), non-reserved email domains (allowing `example.com`, `example.invalid`, `users.noreply.github.com`, `*.example`, `*.invalid`), personal/internal terms, and credential/token/PEM key literals.

## 5. Verification
- `node tests/check-docs-lint.test.cjs`
- `DOCS_LINT_NODE_MODULES=<path-to-mermaid-jsdom-node_modules> DOCS_LINT_REQUIRE_MERMAID=true node scripts/lint-docs.mjs --root .`
- `node scripts/public-safety.mjs --root .`
