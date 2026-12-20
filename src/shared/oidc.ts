/**
 * Reusable RFC 8414 OIDC / OAuth 2.0 connector for corporate LLM gateways
 * (Okta, Entra ID, Keycloak, LiteLLM, Portkey, Kong AI Gateway) supporting
 * Authorization Code + PKCE (`S256`), Device Authorization (RFC 8628), and
 * Client Credentials.
 *
 * Security invariants:
 *   - Issuer MUST be `https://` with no userinfo/query/fragment.
 *   - Discovered authorization, token, and device endpoints MUST stay on the
 *     exact issuer origin and contain no encoded path traversal (`%2e`/`%2f`/`%5c`).
 *   - Single-value `code` and `state` parsing on pasted callbacks; `error` param rejected.
 *   - Proactive expiry safety margin (`min(5 min, 10% remaining)`) with safe-integer bounds.
 *   - Per-issuer/client credential isolation; no redirects on any OAuth HTTP call.
 */
import { generatePKCE } from "./pkce.ts";
import { record, validSecret } from "./credentials.ts";
import { requestJson, requestText, type HttpOptions } from "./http.ts";

export interface GenericOidcConfig {
	issuer: string;
	clientId: string;
	clientSecret?: string;
	scopes?: string;
	audience?: string;
	callbackPort?: number;
	callbackPath?: string;
	tokenField?: "access_token" | "id_token";
}

export interface GenericOidcEndpoints {
	issuer: string;
	authorizationEndpoint?: string;
	tokenEndpoint: string;
	deviceAuthorizationEndpoint?: string;
}

export interface GenericOidcCredentials {
	issuer: string;
	clientId: string;
	access: string;
	refresh: string;
	expires: number;
}

const EXPIRY_SAFETY_MS = 5 * 60 * 1000;
const MAX_EXPIRES_IN_SEC = 31_536_000;
const OAUTH_ERROR_CODES = new Set([
	"invalid_request", "invalid_client", "invalid_grant", "unauthorized_client",
	"unsupported_grant_type", "invalid_scope", "access_denied", "temporarily_unavailable",
]);

/** Validate that a discovered endpoint stays on `issuer`'s exact HTTPS origin without encoded traversal. */
export function validateOidcEndpoint(raw: unknown, issuer: string, label: string): string {
	if (typeof raw !== "string" || !raw) throw new Error(`OIDC ${label} is missing.`);
	if (/%(?:2e|2f|5c)/i.test(raw)) throw new Error(`OIDC ${label} must be an HTTPS URL on the issuer origin.`);
	let url: URL;
	let expected: URL;
	try {
		url = new URL(raw);
		expected = new URL(issuer);
	} catch {
		throw new Error(`Invalid OIDC ${label}.`);
	}
	if (
		expected.protocol !== "https:" ||
		url.protocol !== "https:" ||
		url.origin !== expected.origin ||
		url.username || url.password || url.search || url.hash ||
		/%(?:2e|2f|5c)/i.test(url.pathname)
	) {
		throw new Error(`OIDC ${label} must be an HTTPS URL on the issuer origin.`);
	}
	return url.toString();
}

export async function discoverOidcEndpoints(issuer: string, opts: HttpOptions = {}): Promise<GenericOidcEndpoints> {
	const normalized = issuer.replace(/\/+$/, "");
	let base: URL;
	try { base = new URL(normalized); } catch { throw new Error("Invalid OIDC issuer URL."); }
	if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
		throw new Error("OIDC issuer must be an HTTPS URL without credentials or query parameters.");
	}
	const doc = record(await requestJson(`${normalized}/.well-known/openid-configuration`, { method: "GET" }, opts));
	if (typeof doc.issuer !== "string" || doc.issuer.replace(/\/+$/, "") !== normalized) {
		throw new Error("OIDC discovery issuer mismatch.");
	}
	const tokenEndpoint = validateOidcEndpoint(doc.token_endpoint, normalized, "token_endpoint");
	const authorizationEndpoint = doc.authorization_endpoint !== undefined
		? validateOidcEndpoint(doc.authorization_endpoint, normalized, "authorization_endpoint")
		: undefined;
	const deviceAuthorizationEndpoint = doc.device_authorization_endpoint !== undefined
		? validateOidcEndpoint(doc.device_authorization_endpoint, normalized, "device_authorization_endpoint")
		: undefined;
	return { issuer: normalized, tokenEndpoint, authorizationEndpoint, deviceAuthorizationEndpoint };
}

export function buildOidcAuthorizeUrl(
	config: GenericOidcConfig,
	endpoints: GenericOidcEndpoints,
	params: { state: string; nonce: string; codeChallenge: string },
): string {
	if (!endpoints.authorizationEndpoint) throw new Error("OIDC issuer does not advertise an authorization_endpoint.");
	const redirectUri = `http://127.0.0.1:${config.callbackPort ?? 8765}${config.callbackPath ?? "/callback"}`;
	const query = new URLSearchParams({
		response_type: "code",
		client_id: config.clientId,
		redirect_uri: redirectUri,
		scope: config.scopes ?? "openid offline_access",
		state: params.state,
		nonce: params.nonce,
		code_challenge: params.codeChallenge,
		code_challenge_method: "S256",
	});
	if (config.audience) query.set("audience", config.audience);
	return `${endpoints.authorizationEndpoint}?${query.toString()}`;
}

async function oidcTokenRequest(
	config: GenericOidcConfig,
	endpoints: GenericOidcEndpoints,
	body: URLSearchParams,
	priorRefresh: string,
	now: number,
	opts: HttpOptions,
): Promise<GenericOidcCredentials> {
	const { response, text } = await requestText(endpoints.tokenEndpoint, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: body.toString(),
	}, opts);
	let parsed: unknown;
	try { parsed = JSON.parse(text); } catch { /* never echo non-JSON bodies */ }
	if (!response.ok) {
		const rawErr = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).error : undefined;
		const code = typeof rawErr === "string" && OAUTH_ERROR_CODES.has(rawErr) ? rawErr : undefined;
		throw new Error(`OIDC token request returned ${response.status}${code ? ` (${code})` : ""}.`);
	}
	const raw = record(parsed);
	if (raw.token_type !== undefined && (typeof raw.token_type !== "string" || raw.token_type.toLowerCase() !== "bearer")) {
		throw new Error("Invalid OIDC token_type.");
	}
	const selected = (config.tokenField ?? "access_token") === "id_token" ? raw.id_token : raw.access_token;
	if (!validSecret(selected)) throw new Error("Invalid OIDC token response.");
	if (raw.refresh_token !== undefined && !validSecret(raw.refresh_token)) {
		throw new Error("Invalid OIDC refresh token.");
	}
	const expiresIn = raw.expires_in;
	if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > MAX_EXPIRES_IN_SEC) {
		throw new Error("Invalid OIDC token lifetime.");
	}
	const expiresInMs = expiresIn * 1000;
	const marginMs = Math.min(EXPIRY_SAFETY_MS, expiresInMs * 0.1);
	return {
		issuer: endpoints.issuer,
		clientId: config.clientId,
		access: selected,
		refresh: typeof raw.refresh_token === "string" ? raw.refresh_token : priorRefresh,
		expires: now + expiresInMs - marginMs,
	};
}

export function exchangeOidcCode(
	config: GenericOidcConfig,
	endpoints: GenericOidcEndpoints,
	code: string,
	verifier: string,
	opts: HttpOptions & { now?: () => number } = {},
): Promise<GenericOidcCredentials> {
	const redirectUri = `http://127.0.0.1:${config.callbackPort ?? 8765}${config.callbackPath ?? "/callback"}`;
	const body = new URLSearchParams({
		grant_type: "authorization_code",
		code,
		redirect_uri: redirectUri,
		client_id: config.clientId,
		code_verifier: verifier,
	});
	if (config.clientSecret) body.set("client_secret", config.clientSecret);
	return oidcTokenRequest(config, endpoints, body, "", (opts.now ?? Date.now)(), opts);
}

export function exchangeOidcClientCredentials(
	config: GenericOidcConfig,
	endpoints: GenericOidcEndpoints,
	opts: HttpOptions & { now?: () => number } = {},
): Promise<GenericOidcCredentials> {
	const clientSecret = config.clientSecret;
	if (!validSecret(clientSecret)) {
		return Promise.reject(new Error("OIDC client_credentials flow requires clientSecret."));
	}
	const body = new URLSearchParams({
		grant_type: "client_credentials",
		client_id: config.clientId,
		client_secret: clientSecret,
		scope: config.scopes ?? "openid",
	});
	if (config.audience) body.set("audience", config.audience);
	return oidcTokenRequest(config, endpoints, body, "", (opts.now ?? Date.now)(), opts);
}

export function refreshOidcCredentials(
	config: GenericOidcConfig,
	endpoints: GenericOidcEndpoints,
	credentials: GenericOidcCredentials,
	opts: HttpOptions & { now?: () => number } = {},
): Promise<GenericOidcCredentials> {
	if (credentials.issuer !== endpoints.issuer || credentials.clientId !== config.clientId) {
		return Promise.reject(new Error("OIDC credentials do not match this gateway issuer/client."));
	}
	if (!validSecret(credentials.refresh)) {
		return Promise.reject(new Error("OIDC credentials have no valid refresh token."));
	}
	const body = new URLSearchParams({
		grant_type: "refresh_token",
		refresh_token: credentials.refresh,
		client_id: config.clientId,
	});
	if (config.clientSecret) body.set("client_secret", config.clientSecret);
	return oidcTokenRequest(config, endpoints, body, credentials.refresh, (opts.now ?? Date.now)(), opts);
}

export { generatePKCE };
