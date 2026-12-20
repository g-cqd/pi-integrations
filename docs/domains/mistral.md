# Mistral Domain (`mistral`)

- **Provider ID:** `mistral` (reuses Pi's built-in provider id)
- **Login Label:** **Mistral Vibe (Console sign-in)**
- **Credential Type:** Browser PKCE approval exchanged for a Mistral API key
- **Models Offered:** Pi's native Mistral catalog, including catalog updates from `pi update --models`.

> [!NOTE]
> This domain registers under Pi's built-in `mistral` provider id, so `MISTRAL_API_KEY` stays available alongside Console sign-in. For Vibe CLI OIDC subscription sign-in, see [`mistral-vibe`](mistral-vibe.md).

---

## Sign-In Flow

1. Generates a fresh PKCE `S256` verifier and challenge.
2. Calls `POST https://console.mistral.ai/api/vibe/sign-in` (`User-Agent: python-httpx2/2.16.0`) with the challenge.
3. Validates `process_id`, future `expires_at`, and Console origin/path boundaries (`trustedUrl`).
4. Displays the browser sign-in URL and polls `poll_url` every 3 seconds (capped at 10 minutes).
5. On `status === "completed"`, exchanges `exchange_token` + `code_verifier` at `POST /api/vibe/sign-in/<process_id>/exchange` and stores the returned `api_key`.
