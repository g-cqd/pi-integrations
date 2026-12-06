# Mistral Vibe Domain (`mistral-vibe`)

- **Provider ID:** `mistral-vibe`
- **Login Label:** **Mistral Vibe (Vibe CLI sign-in)**
- **Credential Type:** OIDC ID token (subscription), rotating refresh token
- **Models Offered:** Pi's whole Mistral catalog, the same as the `mistral` domain.

This domain authenticates **exactly like the Vibe CLI**, so model requests land on the account's Vibe subscription credits instead of an API-key billing pool. Protocol replicated from Mistral's public Vibe source (mistral-vibe 3.2.1: `vibe/setup/auth/_oidc_config.py`, `_oidc_client.py`, `_oidc_service.py`, `_oidc_tenant.py`).

---

## How requests authenticate

```
Authorization: Bearer <OIDC ID token>
x-external-organization-id: <discovered organization>
x-external-workspace-id:    <discovered workspace>
user-agent: Mistral-Vibe/3.2.1
```

The ID token is the request credential (the Vibe CLI's `IdTokenGrant`), sent only to `https://api.mistral.ai`. The tenant headers are the ones the platform gateway requires with an ID token; they are declared as env templates (`$VIBE_ORG_ID`, `$VIBE_WORKSPACE_ID`) resolved from the stored credential's `env`, so they keep working across refreshes. `VIBE_CLI_OIDC_WORKSPACE_ID` selects a workspace at sign-in, matching the Vibe CLI's override.

---

## Sign-In Flow (OIDC authorization-code + PKCE, public client)

1. Discovers `https://auth.mistral.ai/.well-known/openid-configuration` (endpoints must stay on the issuer origin).
2. Builds the authorization URL with the Vibe CLI's public client registration: `client_id 829da7e7-…`, `audience https://api.mistral.ai`, scope `openid offline_access email profile`, fresh PKCE `S256` challenge, `state` and `nonce`.
3. Starts a loopback callback server on `http://127.0.0.1:8766/callback` (the Vibe CLI's fixed redirect). If the port is busy — another sign-in, or the Vibe CLI itself — falls back to pasting the full redirect URL.
4. Exchanges the authorization code + PKCE verifier at the token endpoint (no client secret: public client).
5. Checks the ID token's payload: audience, nonce, future expiry (payload-level, like reading a routing claim; the token arrives over TLS straight from the issuer in response to our one-time code — the same trust boundary as the Vibe CLI's keyring write).
6. Discovers the tenant with the ID token itself: `GET https://api.mistral.ai/v1/users/me/workspaces` (the first workspace wins unless `VIBE_CLI_OIDC_WORKSPACE_ID` selects one).
7. Stores the credential: ID token in `access`, refresh token in `refresh`, ID-token expiry in `expires`, tenant ids in `env`.

## Refresh

Pi refreshes before `expires` passes: a `refresh_token` grant against the same token endpoint (endpoints discovered once and cached, so a refresh fits Pi's refresh budget). A rotated refresh token replaces the stored one; the tenant ids are unchanged, so the header templates keep resolving.

> [!NOTE]
> Tokens live in Pi's `auth.json` under the `mistral-vibe` provider, never in Vibe's Keychain. Sign out with Pi's `/login` UI to clear them. The refresh token is only sent to `auth.mistral.ai`.
