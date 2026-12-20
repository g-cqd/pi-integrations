# Security Policy

`pi-integrations` is experimental software, not an audited authentication client.

## Reporting a Vulnerability

Please use **[GitHub Private Vulnerability Reporting](https://github.com/g-cqd/pi-integrations/security/advisories/new)**.

- **Do not** open public issues or pull requests containing live credentials, OAuth authorization codes, refresh tokens, private account identifiers, raw proxy captures, or unredacted provider error bodies.
- Include the affected commit revision, expected vs. observed behavior, and a minimal reproduction using synthetic data.

---

## Security Boundaries & Guarantees

### 1. Transport & Cancellation Hardening (`src/shared/http.ts`, `src/shared/sse.ts`)
- **No Redirects on Credentialed Calls:** Every request sets `redirect: "error"` so bearer tokens and OAuth grants are never forwarded across HTTP redirects.
- **Signal-Raced Body Reads:** Both the 30-second request timeout and caller `AbortSignal` race every chunk read (`Promise.race([reader.read(), abortRace])`), preventing a peer that sends headers and stalls the body from pinning the process indefinitely.
- **Bounded Memory:** One-shot HTTP responses are capped at **1 MiB** (`RESPONSE_LIMIT_BYTES`), and SSE streams are capped at **4 MiB per event** (`SSE_MAX_EVENT_BYTES`).
- **No Automatic Retries on Grants:** Single-use authorization codes and rotating refresh tokens are never retried automatically on transport failure.

### 2. Loopback & URL Validation (`src/shared/loopback.ts`, `src/shared/urls.ts`)
- **Loopback Callback Server (Codex):** Binds `127.0.0.1:1455` for one login attempt, serves `GET` on the exact callback path only, enforces a loopback `Host` header (blocking DNS rebinding), ignores requests with mismatched `state` so stray requests cannot cancel an active login, and serves static HTML that never reflects query parameters.
- **Origin & HTTPS Pinning:** `safeBaseUrl` requires HTTPS (or explicit loopback HTTP for local development) and rejects embedded credentials, queries, or fragments. `trustedUrl` pins Mistral/Vibe browser and polling URLs to the Console origin and path prefix.

### 3. Antigravity (`agy`) Client Secret Handling
- **Obfuscated Bundled Secret + Runtime Fallback:** Antigravity's desktop OAuth client secret is stored in `src/domains/agy/bundled-secret.ts` using a two-pass SplitMix64 Fisher-Yates + XOR stream codec (identical to `Ask`'s `ObfuscationRuntime` `SI.v`) and confirmed against Google's token endpoint at runtime so no local `agy` install is required. If Google rotates the secret, `src/domains/agy/secret-resolver.ts` automatically falls back to scanning an installed `agy` binary in memory (never executing it), or reading `AGY_OAUTH_CLIENT_SECRET` / `~/.config/pi-integrations/agy-oauth-client-secret`.
- **Multi-Encoding Repository Guard:** `test/agy/no-bundled-secret.test.ts` scans all source, config, and documentation files for plaintext, reversed, concatenated, `base64`, `base64url`, and `hex` credentials, with a canary test proving every decoder fires.
- **Token Redaction:** Provider error formatters in Antigravity, Codex, and Claude strip `ya29.`, `1//`, `GOCSPX-`, `sk-ant-`, and `Bearer` token shapes before surfacing diagnostics.

### 4. Cached Catalog & Header Isolation (`src/domains/mistral-vibe/catalog.ts`)
- **Strict Allowlisted Projection:** Cached models from `models-store.json` are size-capped (2 MiB), validated field-by-field, and projected into fresh allowlisted objects that never carry `headers` into `extension.models` (preventing Pi's `!command` shell execution and `$ENV` exfiltration).
- **Shell-Free Metadata:** Vibe request attribution uses `execFileSync("/usr/bin/sw_vers", ["-productVersion"], { env: {} })` rather than shell `execSync`, and validates tenant IDs against `/^[A-Za-z0-9._-]{1,128}$/`.

### 5. Decision Router, Apple Foundation Bridge & Generic Connectors
- **Classifier SSRF Guard (`decision-router/config.ts`, `classifier.ts`):** `PI_DECISION_ROUTER_URL` and classifier endpoints are validated via `safeClassifierUrl()` (HTTPS or loopback only; link-local/cloud metadata hosts rejected). Config and auth store reads are size-capped (1–2 MiB).
- **Verified Swift Bridge (`apple-foundation/provider.ts`):** Compiles exclusively with `/usr/bin/swiftc` (never ambient `SWIFTC` or `PATH`), verifies a content-addressed SHA-256 sidecar with `0o500` permissions before executing the cached binary, and spawns the bridge with an empty environment (`env: {}`).
- **Generic OIDC & Loopback Discovery (`shared/oidc.ts`, `shared/local-discovery.ts`):** OIDC discovery enforces exact HTTPS issuer-origin pinning and rejects encoded traversal; local server discovery strictly probes `http://127.0.0.1:<port>` with zero credentials and `redirect: "error"`.
- **Spettro Origin Pinning (`spettro/provider.ts`):** Browser login URLs are pinned to `spettro.app` (or the configured `SPETTRO_API_URL` host).

### 4. Local Execution & Credential Persistence
- **OS Permissions:** Pi extensions and the compiled Apple Foundation Models Swift bridge (`~/.cache/pi-integrations/apple-foundation/apple-fm-bridge-v2`) run with the user's operating-system permissions.
- **Plaintext Storage:** Pi stores credentials in `~/.pi/agent/auth.json`. Running `/logout` removes the local entry from Pi but does not prove server-side token revocation; revoke exposed tokens in your provider's account settings.
