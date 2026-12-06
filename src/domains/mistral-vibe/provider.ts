/**
 * Pi provider that authenticates exactly like the Vibe CLI: OIDC ID token as
 * the Bearer credential plus the tenant headers the Mistral platform gateway
 * requires, so model requests land on the account's Vibe subscription.
 *
 * The stored credential keeps the ID token in `access` (the request
 * credential), the refresh token in `refresh`, the ID token's expiry in
 * `expires` (Pi refreshes before it passes), and the discovered tenant ids in
 * `env`, which interpolate into the declared header templates. Every
 * completion also rides the Vibe attribution in its body's `metadata`, so
 * the request lands in the Vibe quota marts rather than API usage.
 */
import type { OAuthLoginCallbacks } from "@earendil-works/pi-ai/compat";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { generatePKCE } from "../../shared/pkce.ts";
import { startLoopback, type LoopbackServer } from "../../shared/loopback.ts";
import { validSecret, type HttpOptions } from "../../shared/index.ts";
import { selectMistralCatalog } from "../mistral/provider.ts";
import { VIBE_VERSION, withVibeAttribution } from "./attribution.ts";
import {
	AUDIENCE,
	CLIENT_ID,
	REDIRECT_URI,
	buildAuthorizeUrl,
	discoverEndpoints,
	discoverWorkspace,
	exchangeAuthorizationCode,
	refreshVibeTokens,
	validatedIdToken,
	type OidcEndpoints,
	type VibeTokens,
} from "./oauth.ts";

export { selectMistralCatalog };

export const PROVIDER_ID = "mistral-vibe";

/**
 * Tenant headers the platform gateway requires with an ID token, plus the
 * Vibe client identity. Values are templates resolved from the stored
 * credential's `env` (VIBE_ORG_ID / VIBE_WORKSPACE_ID), never literals.
 */
export const TENANT_HEADERS = {
	"x-external-organization-id": "$VIBE_ORG_ID",
	"x-external-workspace-id": "$VIBE_WORKSPACE_ID",
	"user-agent": `Mistral-Vibe/${VIBE_VERSION}`,
} as const;

const LOOPBACK_PORT = 8766;
const LOOPBACK_PATH = "/callback";
const LOGIN_TOTAL_TIMEOUT_MS = 10 * 60 * 1000;

type LoopbackStarter = (options: {
	port: number;
	path: string;
	state: string;
	signal?: AbortSignal;
}) => Promise<LoopbackServer>;

interface Dependencies extends HttpOptions {
	models: NonNullable<ProviderConfig["models"]>;
	streamSimple: NonNullable<ProviderConfig["streamSimple"]>;
	now?: () => number;
	random?: () => string;
	loopback?: LoopbackStarter;
}

function randomToken(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(32)),
		(b) => b.toString(16).padStart(2, "0")).join("");
}

/** Parse a pasted loopback redirect URL; the paste fallback when port 8766 is busy. */
function parseCallbackCode(pasted: string, expectedState: string): string {
	const text = pasted.trim();
	if (!text || text.length > 4096) throw new Error("Invalid pasted redirect URL.");
	let url: URL;
	try { url = new URL(text); } catch { throw new Error("Invalid pasted redirect URL."); }
	const expected = new URL(REDIRECT_URI);
	if (url.origin !== expected.origin || url.username || url.password || url.hash) {
		throw new Error("The pasted redirect URL is not the sign-in redirect.");
	}
	if (url.pathname !== expected.pathname) throw new Error("The pasted redirect URL is not the sign-in redirect.");
	if (url.searchParams.get("error")) {
		throw new Error("Authorization was not completed. Restart /login.");
	}
	const code = url.searchParams.get("code");
	if (!code || !validSecret(code) || url.searchParams.get("state") !== expectedState) {
		throw new Error("The pasted redirect URL does not match this sign-in attempt.");
	}
	return code;
}

export function createMistralVibeProvider(deps: Dependencies): ProviderConfig {
	const now = deps.now ?? Date.now;
	const random = deps.random ?? randomToken;
	const startServer = deps.loopback ?? startLoopback;
	// Endpoints discovered once per provider instance: login fills the cache and
	// refresh reuses it, so a refresh stays inside Pi's 15-second budget.
	let endpoints: OidcEndpoints | undefined;
	const resolveEndpoints = async (signal?: AbortSignal) => {
		endpoints ??= await discoverEndpoints({ ...deps, signal });
		return endpoints;
	};

	function tenantEnv(organizationId: string, workspaceId: string) {
		return { VIBE_ORG_ID: organizationId, VIBE_WORKSPACE_ID: workspaceId };
	}

	function loginCredentials(tokens: VibeTokens, expiresAtMs: number, organizationId: string, workspaceId: string) {
		if (tokens.refreshToken === null) {
			throw new Error("OIDC sign-in returned no refresh token; sign in again.");
		}
		return {
			access: tokens.idToken,
			refresh: tokens.refreshToken,
			expires: expiresAtMs,
			env: tenantEnv(organizationId, workspaceId),
		};
	}

	return {
		name: "Mistral Vibe",
		baseUrl: AUDIENCE,
		api: "mistral-conversations",
		models: deps.models,
		streamSimple: (model, context, options) =>
			deps.streamSimple(model, context, withVibeAttribution(options ?? {}, context.messages)),
		headers: { ...TENANT_HEADERS },
		oauth: {
			name: "Mistral Vibe (Vibe CLI sign-in)",
			isSubscription: true,
			login: async (callbacks: OAuthLoginCallbacks) => {
				callbacks.signal?.throwIfAborted();
				const { verifier, challenge } = await generatePKCE();
				callbacks.signal?.throwIfAborted();
				const state = random();
				const nonce = random();
				const oidc = await resolveEndpoints(callbacks.signal);
				callbacks.signal?.throwIfAborted();
				const url = buildAuthorizeUrl(oidc, { state, nonce, codeChallenge: challenge });
				const total = AbortSignal.timeout(LOGIN_TOTAL_TIMEOUT_MS);
				const signal = callbacks.signal ? AbortSignal.any([callbacks.signal, total]) : total;
				let loopback: LoopbackServer | undefined;
				try {
					try {
						loopback = await startServer({ port: LOOPBACK_PORT, path: LOOPBACK_PATH, state, signal });
					} catch {
						// Port 8766 is busy (another sign-in or the Vibe CLI itself):
						// the browser still lands on the redirect URL, which the
						// user can paste back after signing in.
					}
					callbacks.onAuth({
						url,
						instructions: loopback
							? "Sign in to Mistral in your browser. Pi completes the sign-in from the local redirect."
							: "Sign in to Mistral in your browser, then paste the full redirect URL (http://127.0.0.1:8766/callback?…) here.",
					});
					const code = loopback
						? await loopback.result
						: parseCallbackCode(await callbacks.onPrompt({
							message: "Paste the full redirect URL from the browser's address bar:",
							placeholder: "http://127.0.0.1:8766/callback?code=…",
						}), state);
					signal.throwIfAborted();
					const tokens = await exchangeAuthorizationCode(oidc, code, verifier, { ...deps, signal });
					const id = validatedIdToken(tokens.idToken, { nonce, now: now() });
					signal.throwIfAborted();
					const wantedWorkspaceId = process.env.VIBE_CLI_OIDC_WORKSPACE_ID?.trim() || undefined;
					const tenant = await discoverWorkspace(tokens.idToken, { ...deps, signal, wantedWorkspaceId });
					callbacks.signal?.throwIfAborted();
					return loginCredentials(tokens, id.expiresAtMs, tenant.organizationId, tenant.workspaceId);
				} finally {
					loopback?.close();
				}
			},
			refreshToken: async (credentials, signal) => {
				signal?.throwIfAborted();
				const oidc = await resolveEndpoints(signal);
				const tokens = await refreshVibeTokens(oidc, credentials.refresh, { ...deps, signal });
				const id = validatedIdToken(tokens.idToken, { now: now() });
				return {
					...credentials,
					access: tokens.idToken,
					refresh: tokens.refreshToken ?? credentials.refresh,
					expires: id.expiresAtMs,
				};
			},
			getApiKey: (credentials) => credentials.access,
		},
	};
}
