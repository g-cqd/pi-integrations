/**
 * Pi provider that authenticates like the Vibe CLI: OIDC ID token as the Bearer
 * credential plus the tenant headers the Mistral platform gateway requires, so
 * model requests land on the account's Vibe subscription.
 *
 * The stored credential keeps the ID token in `access`, the rotating refresh
 * token in `refresh`, the safety-margined ID token expiry in `expires`, and the
 * validated tenant IDs in `env` (`VIBE_ORG_ID`, `VIBE_WORKSPACE_ID`), which
 * interpolate into `TENANT_HEADERS`. Every completion rides Vibe attribution in
 * its body's `metadata` so usage lands in Vibe's request marts.
 */
import type { OAuthLoginCallbacks } from "@earendil-works/pi-ai/compat";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { generatePKCE } from "../../shared/pkce.ts";
import { awaitAuthorizationInput, startLoopback, type LoopbackServer } from "../../shared/loopback.ts";
import { validSecret, type HttpOptions } from "../../shared/index.ts";
import { selectMistralCatalog } from "../mistral/provider.ts";
import { VIBE_VERSION, withVibeAttribution } from "./attribution.ts";
import {
	AUDIENCE,
	REDIRECT_URI,
	buildAuthorizeUrl,
	discoverEndpoints,
	discoverWorkspace,
	exchangeAuthorizationCode,
	isValidTenantId,
	refreshVibeTokens,
	validatedIdToken,
	type OidcEndpoints,
	type VibeTokens,
} from "./oauth.ts";
import { vibeUserAgent, type VibeVersionResolver } from "./versions.ts";

export { selectMistralCatalog };

export const PROVIDER_ID = "mistral-vibe";

/**
 * Tenant headers the platform gateway requires with an ID token, plus the
 * Mistral Vibe CLI User-Agent (`mistral-client-python/Mistral-Vibe/<ver>`).
 * Tenant values are env templates resolved from the stored credential's `env`.
 */
export const TENANT_HEADERS = {
	"x-external-organization-id": "$VIBE_ORG_ID",
	"x-external-workspace-id": "$VIBE_WORKSPACE_ID",
	"user-agent": vibeUserAgent(VIBE_VERSION),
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
	versions?: VibeVersionResolver;
}

function randomToken(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(32)),
		(b) => b.toString(16).padStart(2, "0")).join("");
}

/** Parse a pasted loopback redirect URL; rejects duplicate code/state params and foreign origins. */
export function parseCallbackCode(pasted: string, expectedState: string): string {
	const text = pasted.trim();
	if (!text || text.length > 4096 || !expectedState) throw new Error("Invalid pasted redirect URL.");
	let url: URL;
	try { url = new URL(text); } catch { throw new Error("Invalid pasted redirect URL."); }
	const expected = new URL(REDIRECT_URI);
	if (url.origin !== expected.origin || url.username || url.password || url.hash ||
		url.pathname !== expected.pathname) {
		throw new Error("The pasted redirect URL is not the sign-in redirect.");
	}
	if (url.searchParams.has("error")) {
		throw new Error("Authorization was not completed. Restart /login.");
	}
	const codes = url.searchParams.getAll("code");
	const states = url.searchParams.getAll("state");
	if (codes.length !== 1 || states.length !== 1) {
		throw new Error("The pasted redirect URL does not match this sign-in attempt.");
	}
	const [code, state] = [codes[0]!, states[0]!];
	if (!validSecret(code) || state !== expectedState) {
		throw new Error("The pasted redirect URL does not match this sign-in attempt.");
	}
	return code;
}

function requireTenantEnv(credentials: Record<string, unknown>): { VIBE_ORG_ID: string; VIBE_WORKSPACE_ID: string } {
	const env = credentials.env;
	if (!env || typeof env !== "object" || Array.isArray(env)) {
		throw new Error("Mistral Vibe credentials are missing tenant metadata. Run /login again.");
	}
	const record = env as Record<string, unknown>;
	if (!isValidTenantId(record.VIBE_ORG_ID) || !isValidTenantId(record.VIBE_WORKSPACE_ID)) {
		throw new Error("Mistral Vibe credentials have invalid tenant metadata. Run /login again.");
	}
	return { VIBE_ORG_ID: record.VIBE_ORG_ID, VIBE_WORKSPACE_ID: record.VIBE_WORKSPACE_ID };
}

export function createMistralVibeProvider(deps: Dependencies): ProviderConfig {
	const now = deps.now ?? Date.now;
	const random = deps.random ?? randomToken;
	const startServer = deps.loopback ?? startLoopback;
	const fallbackSessionId = crypto.randomUUID();
	// Endpoints discovered once per provider instance; concurrent callers share one in-flight lookup.
	let endpoints: OidcEndpoints | undefined;
	let discoveryInFlight: Promise<OidcEndpoints> | undefined;
	const resolveEndpoints = async (signal?: AbortSignal) => {
		if (endpoints) return endpoints;
		if (!discoveryInFlight) {
			discoveryInFlight = discoverEndpoints({ ...deps, signal })
				.then((resolved) => { endpoints = resolved; return resolved; })
				.finally(() => { discoveryInFlight = undefined; });
		}
		return discoveryInFlight;
	};

	function loginCredentials(tokens: VibeTokens, expiresAtMs: number, organizationId: string, workspaceId: string) {
		if (tokens.refreshToken === null) {
			throw new Error("OIDC sign-in returned no refresh token; sign in again.");
		}
		return {
			access: tokens.idToken,
			refresh: tokens.refreshToken,
			expires: expiresAtMs,
			env: { VIBE_ORG_ID: organizationId, VIBE_WORKSPACE_ID: workspaceId },
		};
	}

	return {
		name: "Mistral Vibe",
		baseUrl: AUDIENCE,
		api: "mistral-conversations",
		models: deps.models,
		streamSimple: (model, context, options) => {
			const resolveVersion = deps.versions ? () => deps.versions!(options?.signal) : undefined;
			const attributed = withVibeAttribution(options ?? {}, context.messages, {
				fallbackSessionId,
				resolveVersion,
			});
			return deps.streamSimple(model, context, attributed);
		},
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
						// Port 8766 is busy: fall back to pasting the redirect URL.
					}
					callbacks.onAuth({
						url,
						instructions: loopback
							? "Sign in to Mistral in your browser. Pi completes the sign-in from the local redirect."
							: "Sign in to Mistral in your browser, then paste the full redirect URL (http://127.0.0.1:8766/callback?…) here.",
					});
					const manual = callbacks.onManualCodeInput
						?? (loopback ? undefined : () => callbacks.onPrompt({
							message: "Paste the full redirect URL from the browser's address bar:",
							placeholder: "http://127.0.0.1:8766/callback?code=…",
						}));
					const input = await awaitAuthorizationInput({ loopback, manual });
					signal.throwIfAborted();
					const code = input.type === "callback" ? input.code : parseCallbackCode(input.input, state);
					const tokens = await exchangeAuthorizationCode(oidc, code, verifier, { ...deps, signal });
					const id = validatedIdToken(tokens.idToken, { nonce, now: now() });
					signal.throwIfAborted();
					const wantedWorkspaceId = process.env.VIBE_CLI_OIDC_WORKSPACE_ID?.trim() || undefined;
					const tenant = await discoverWorkspace(tokens.idToken, { ...deps, signal, wantedWorkspaceId });
					signal.throwIfAborted();
					return loginCredentials(tokens, id.expiresAtMs, tenant.organizationId, tenant.workspaceId);
				} finally {
					loopback?.close();
				}
			},
			refreshToken: async (credentials, signal) => {
				signal?.throwIfAborted();
				if (!validSecret(credentials.refresh)) {
					throw new Error("Mistral Vibe credentials cannot be refreshed. Run /login again.");
				}
				const env = requireTenantEnv(credentials as Record<string, unknown>);
				const oidc = await resolveEndpoints(signal);
				const tokens = await refreshVibeTokens(oidc, credentials.refresh, { ...deps, signal });
				const id = validatedIdToken(tokens.idToken, { now: now() });
				return {
					...credentials,
					access: tokens.idToken,
					refresh: tokens.refreshToken ?? credentials.refresh,
					expires: id.expiresAtMs,
					env,
				};
			},
			getApiKey: (credentials) => {
				if (!validSecret(credentials.access)) {
					throw new Error("Mistral Vibe credentials are invalid. Run /login again.");
				}
				requireTenantEnv(credentials as Record<string, unknown>);
				return credentials.access;
			},
		},
	};
}
