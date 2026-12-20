# Mistral Vibe Domain (`mistral-vibe`)

- **Provider ID:** `mistral-vibe`
- **Login Label:** **Mistral Vibe (Vibe CLI sign-in)**
- **Credential Type:** OIDC ID token (subscription), rotating refresh token
- **Models Offered:** Pi's Mistral catalog overlaid with sanitized chat models from Pi's cached `models-store.json`.

This domain authenticates like the Mistral Vibe CLI (`3.2.1`, tracked hourly via Homebrew's `mistral-vibe` formula), so model requests land on the account's Vibe subscription credits instead of an API-key billing pool.

---

## How requests authenticate

```
Authorization: Bearer <OIDC ID token>
x-external-organization-id: <discovered organization>
x-external-workspace-id:    <discovered workspace>
user-agent: mistral-client-python/Mistral-Vibe/<version>
```

Completion bodies carry Vibe CLI's `metadata` (`call_source: vibe_code`, `host_kind: local`, `call_type`, `session_id`, `version`, etc.) so usage is attributed to Vibe quota. Tenant headers are resolved from the stored credential's `env` (`VIBE_ORG_ID`, `VIBE_WORKSPACE_ID`), validated against `/^[A-Za-z0-9._-]{1,128}$/`. `VIBE_CLI_OIDC_WORKSPACE_ID` selects a workspace at sign-in.

---

## Sign-In & Refresh

1. Discovers `https://auth.mistral.ai/.well-known/openid-configuration` (HTTPS on issuer origin, no encoded traversal).
2. Opens the authorization URL (`client_id 829da7e7-…`, `audience https://api.mistral.ai`, `scope openid offline_access email profile`, PKCE `S256`, `state`, `nonce`).
3. Listens on `http://127.0.0.1:8766/callback` while racing `onManualCodeInput` (falling back to pasted redirect URL if port 8766 is busy).
4. Exchanges the code + PKCE verifier (public client) and validates ID token `iss`, `aud`, `nonce`, `sub`, and future `exp` with a proactive refresh safety margin (`min(5 min, 10% remaining)`).
5. Discovers the tenant via `GET https://api.mistral.ai/v1/users/me/workspaces` and stores the credential with tenant IDs in `env`.
6. Refresh rotates tokens against the cached token endpoint and preserves validated tenant IDs.
