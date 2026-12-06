/**
 * Vibe CLI sign-in protocol, replicated from Mistral's public Vibe source
 * (mistral-vibe 3.2.1: `vibe/setup/auth/_oidc_config.py`, `_oidc_client.py`,
 * `_oidc_service.py`, `_oidc_tenant.py`).
 *
 * OIDC authorization-code + PKCE against auth.mistral.ai with the CLI's public
 * client registration (no client secret), then tenant discovery on the
 * platform API. Model requests authenticate exactly like the Vibe CLI: the
 * OIDC ID token as the Bearer credential plus the tenant headers the platform
 * gateway requires (`x-external-organization-id`, `x-external-workspace-id`),
 * so consumption lands on the account's Vibe subscription rather than an
 * API-key billing pool.
 *
 * ID tokens are read, not signature-verified: they arrive over TLS from the
 * issuer's token endpoint in direct response to our one-time code + PKCE
 * verifier, the same trust boundary as the Vibe CLI's keyring write. Network
 * helpers accept injected fetch implementations for offline testing.
 */
import { jwtPayload } from "../../shared/jwt.ts";
import { record, requestJson, validSecret, type HttpOptions } from "../../shared/index.ts";

export const ISSUER = "https://auth.mistral.ai";
export const CLIENT_ID = "829da7e7-628f-4795-829a-8cca609c76d4";
export const AUDIENCE = "https://api.mistral.ai";
export const REDIRECT_URI = "http://127.0.0.1:8766/callback";
export const SCOPE = "openid offline_access email profile";
export const WORKSPACES_ENDPOINT = "https://api.mistral.ai/v1/users/me/workspaces";
/** User-Agent the Vibe CLI family identifies with on platform requests. */
export const VIBE_USER_AGENT = "Mistral-Vibe/3.2.1";

const WORKSPACE_PAGE_SIZE = 100;
const WORKSPACE_MAX_PAGES = 10;

/** The issuer's authorization and token endpoints, discovered once and cached. */
export interface OidcEndpoints {
	authorizationEndpoint: string;
	tokenEndpoint: string;
}

/** One token-endpoint response: the ID token is the request credential. */
export interface VibeTokens {
	idToken: string;
	accessToken: string;
	refreshToken: string | null;
	expiresIn: number;
}

/** The organization and workspace an ID token acts in; not secret. */
export interface VibeTenant {
	organizationId: string;
	workspaceId: string;
}

function issuerUrl(value: unknown, label: string): string {
	if (typeof value !== "string" || !value) throw new Error(`OIDC ${label} is missing.`);
	let url: URL;
	try { url = new URL(value); } catch { throw new Error(`Invalid OIDC ${label}.`); }
	const expected = new URL(ISSUER);
	if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
		url.host !== expected.host) {
		throw new Error(`OIDC ${label} must be an HTTPS URL on the issuer origin.`);
	}
	return url.toString();
}

/** Discovery with the Vibe CLI's validation: issuer must match, endpoints stay on the issuer origin. */
export async function discoverEndpoints(opts: HttpOptions): Promise<OidcEndpoints> {
	const metadata = record(await requestJson(`${ISSUER}/.well-known/openid-configuration`, { method: "GET" }, opts));
	if (metadata.issuer !== ISSUER) throw new Error("OIDC discovery issuer mismatch.");
	return {
		authorizationEndpoint: issuerUrl(metadata.authorization_endpoint, "authorization endpoint"),
		tokenEndpoint: issuerUrl(metadata.token_endpoint, "token endpoint"),
	};
}

export function buildAuthorizeUrl(
	endpoints: OidcEndpoints,
	params: { state: string; nonce: string; codeChallenge: string },
): string {
	const query = new URLSearchParams({
		response_type: "code",
		client_id: CLIENT_ID,
		redirect_uri: REDIRECT_URI,
		scope: SCOPE,
		state: params.state,
		nonce: params.nonce,
		code_challenge: params.codeChallenge,
		code_challenge_method: "S256",
		audience: AUDIENCE,
	});
	return `${endpoints.authorizationEndpoint}?${query.toString()}`;
}

async function tokenRequest(endpoint: string, body: URLSearchParams, opts: HttpOptions): Promise<VibeTokens> {
	const raw = record(await requestJson(endpoint, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: body.toString(),
	}, opts));
	if (!validSecret(raw.id_token)) {
		// The Vibe CLI treats a missing renewed ID token as a required re-login.
		throw new Error("OIDC token response has no ID token; sign in again.");
	}
	if (!validSecret(raw.access_token)) throw new Error("Invalid OIDC token response.");
	if (raw.refresh_token !== undefined && !validSecret(raw.refresh_token)) {
		throw new Error("Invalid OIDC token response.");
	}
	const expiresIn = raw.expires_in;
	if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
		throw new Error("Invalid OIDC token lifetime.");
	}
	return {
		idToken: raw.id_token,
		accessToken: raw.access_token,
		refreshToken: typeof raw.refresh_token === "string" ? raw.refresh_token : null,
		expiresIn,
	};
}

/** Public-client authorization-code exchange: no client secret, PKCE verifier in the body. */
export function exchangeAuthorizationCode(
	endpoints: OidcEndpoints, code: string, verifier: string, opts: HttpOptions,
): Promise<VibeTokens> {
	return tokenRequest(endpoints.tokenEndpoint, new URLSearchParams({
		grant_type: "authorization_code",
		code,
		redirect_uri: REDIRECT_URI,
		client_id: CLIENT_ID,
		code_verifier: verifier,
	}), opts);
}

/** Refresh-token grant; the issuer rotates the refresh token when it returns one. */
export function refreshVibeTokens(
	endpoints: OidcEndpoints, refreshToken: string, opts: HttpOptions,
): Promise<VibeTokens> {
	return tokenRequest(endpoints.tokenEndpoint, new URLSearchParams({
		grant_type: "refresh_token",
		refresh_token: refreshToken,
		client_id: CLIENT_ID,
	}), opts);
}

export interface ValidatedIdToken {
	expiresAtMs: number;
	subject: string;
}

/**
 * Payload-level ID token checks, mirroring the Vibe CLI's ``CodeIDToken``
 * validation: ``iss`` is the issuer, ``aud`` is the CLI client (the audience
 * parameter on the authorization request scopes the *access token* to the API;
 * the ID token itself is issued to the client, which is why the platform
 * gateway accepts it), a 30-second expiry leeway, and the nonce on login.
 */
export function validatedIdToken(token: string, checks: { nonce?: string; now: number }): ValidatedIdToken {
	const payload = jwtPayload(token);
	if (!payload) throw new Error("OIDC ID token is malformed.");
	if (payload.iss !== ISSUER) throw new Error("OIDC ID token is from the wrong issuer.");
	const audiences = payload.aud;
	const list = Array.isArray(audiences) ? audiences : [audiences];
	if (!list.includes(CLIENT_ID)) throw new Error("OIDC ID token is for the wrong audience.");
	if (checks.nonce !== undefined && payload.nonce !== checks.nonce) {
		throw new Error("OIDC ID token nonce mismatch; restart /login.");
	}
	const expires = payload.exp;
	if (typeof expires !== "number" || !Number.isFinite(expires)) {
		throw new Error("OIDC ID token has no expiry.");
	}
	const expiresAtMs = expires * 1000;
	if (expiresAtMs + 30_000 <= checks.now) throw new Error("OIDC ID token has expired; sign in again.");
	const subject = payload.sub;
	if (typeof subject !== "string" || !subject) throw new Error("OIDC ID token has no subject.");
	return { expiresAtMs, subject };
}

interface WorkspaceEntry { id: string; organizationId: string }

function parseWorkspace(value: unknown): WorkspaceEntry | null {
	if (!value || typeof value !== "object") return null;
	const entry = value as Record<string, unknown>;
	const id = entry.id;
	const organizationId = entry.organization_id;
	if (typeof id !== "string" || !id || typeof organizationId !== "string" || !organizationId) return null;
	return { id, organizationId };
}

/**
 * The organization and workspace the ID token acts in. The token names a user,
 * not a tenant: Mistral's records hold the memberships, so the tenant is read
 * over HTTP with the token itself (`/v1/users/me/workspaces`), matching the
 * Vibe CLI's discovery. `wantedWorkspaceId` selects one workspace (the Vibe
 * CLI's VIBE_CLI_OIDC_WORKSPACE_ID override); without it the first workspace
 * wins, as ordered by the platform.
 */
export async function discoverWorkspace(
	idToken: string, opts: HttpOptions & { wantedWorkspaceId?: string },
): Promise<VibeTenant> {
	const wanted = opts.wantedWorkspaceId;
	for (let page = 0; page < WORKSPACE_MAX_PAGES; page++) {
		const url = new URL(WORKSPACES_ENDPOINT);
		url.searchParams.set("limit", String(WORKSPACE_PAGE_SIZE));
		url.searchParams.set("offset", String(page * WORKSPACE_PAGE_SIZE));
		const raw = record(await requestJson(url.toString(), {
			method: "GET",
			headers: { Authorization: `Bearer ${idToken}` },
		}, opts));
		const workspaces = raw.workspaces;
		if (!Array.isArray(workspaces)) throw new Error("Invalid workspace discovery response.");
		for (const entry of workspaces.map(parseWorkspace)) {
			if (entry !== null && (!wanted || entry.id === wanted)) {
				return { organizationId: entry.organizationId, workspaceId: entry.id };
			}
		}
		if (workspaces.length < WORKSPACE_PAGE_SIZE) break;
	}
	throw new Error(wanted
		? `Workspace ${wanted} was not found; check membership or the VIBE_CLI_OIDC_WORKSPACE_ID override.`
		: "No accessible Mistral workspace found for this account.");
}

export { generatePKCE } from "../../shared/pkce.ts";
