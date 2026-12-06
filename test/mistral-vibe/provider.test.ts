import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "bun:test";
import { createMistralVibeProvider, TENANT_HEADERS } from "../../src/domains/mistral-vibe/provider.ts";
import { sequenceFetch, virtualClock, loginCallbacks } from "../support/fixtures.ts";
import { syntheticJwt } from "../support/jwt.ts";
import type { LoopbackServer } from "../../src/shared/loopback.ts";

const NOW = Date.parse("2030-01-01T00:00:00Z");
const RANDOM = "synthetic-random-value";
const CODE = "synthetic-authorization-code";

const discovery = {
	issuer: "https://auth.mistral.ai",
	authorization_endpoint: "https://auth.mistral.ai/authorize",
	token_endpoint: "https://auth.mistral.ai/oauth/token",
	jwks_uri: "https://auth.mistral.ai/.well-known/jwks.json",
};

const CLIENT_ID = "829da7e7-628f-4795-829a-8cca609c76d4";

function idToken(payload: Record<string, unknown> = {}): string {
	return syntheticJwt({
		iss: "https://auth.mistral.ai",
		aud: CLIENT_ID,
		nonce: RANDOM,
		exp: Math.floor((NOW + 3600_000) / 1000),
		sub: "auth0|synthetic-subject",
		...payload,
	});
}

function tokenResponse(payload: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		access_token: "synthetic-access",
		id_token: idToken(),
		refresh_token: "synthetic-refresh",
		expires_in: 3600,
		token_type: "Bearer",
		...payload,
	};
}

const workspaces = {
	workspaces: [
		{ id: "ws_synthetic", organization_id: "org_synthetic" },
		{ id: "ws_other", organization_id: "org_other" },
	],
};

function okLoopback(): (options: { signal?: AbortSignal }) => Promise<LoopbackServer> {
	return async () => ({ port: 0, result: Promise.resolve(CODE), close() {} });
}

function busyLoopback(): (options: { signal?: AbortSignal }) => Promise<LoopbackServer> {
	return async () => { throw new Error("EADDRINUSE"); };
}

function pendingLoopback(): (options: { signal?: AbortSignal }) => Promise<LoopbackServer> {
	return async (options) => ({
		port: 0,
		result: new Promise<string>((_, reject) => {
			const listener = () => reject(options.signal?.reason ?? new Error("Login cancelled"));
			if (options.signal?.aborted) listener();
			else options.signal?.addEventListener("abort", listener, { once: true });
		}),
		close() {},
	});
}

function fixture(payloads: unknown[], overrides: {
	loopback?: (options: { signal?: AbortSignal }) => Promise<LoopbackServer>;
} = {}) {
	const { calls, fetchImpl } = sequenceFetch(payloads);
	const clock = virtualClock(NOW);
	const links: string[] = [];
	const config = createMistralVibeProvider({
		models: [],
		streamSimple: () => { throw new Error("Do not infer during login"); },
		fetchImpl,
		...clock,
		random: () => RANDOM,
		loopback: overrides.loopback ?? okLoopback(),
	});
	const callbacks = loginCallbacks({ onAuth: ({ url }) => { links.push(url); } });
	return { config, calls, callbacks, links };
}

function authorizeParams(url: string): URLSearchParams {
	return new URL(url).searchParams;
}

test("full Vibe CLI login: PKCE authorize URL, code exchange, tenant discovery, ID-token credential", async () => {
	const f = fixture([discovery, tokenResponse(), workspaces]);
	const credentials = await f.config.oauth!.login(f.callbacks);
	assert.equal(credentials.access, idToken());
	assert.equal(credentials.refresh, "synthetic-refresh");
	assert.equal(credentials.expires, NOW + 3600_000);
	assert.deepEqual(credentials.env, { VIBE_ORG_ID: "org_synthetic", VIBE_WORKSPACE_ID: "ws_synthetic" });
	assert.equal(f.calls[0].url, "https://auth.mistral.ai/.well-known/openid-configuration");
	assert.equal(f.calls[1].url, "https://auth.mistral.ai/oauth/token");
	assert.equal(f.calls[2].url, "https://api.mistral.ai/v1/users/me/workspaces?limit=100&offset=0");
	assert.equal((f.calls[2].init.headers as Record<string, string>).Authorization, `Bearer ${idToken()}`);

	const params = authorizeParams(f.links[0]);
	assert.equal(params.get("response_type"), "code");
	assert.equal(params.get("client_id"), "829da7e7-628f-4795-829a-8cca609c76d4");
	assert.equal(params.get("redirect_uri"), "http://127.0.0.1:8766/callback");
	assert.equal(params.get("scope"), "openid offline_access email profile");
	assert.equal(params.get("audience"), "https://api.mistral.ai");
	assert.equal(params.get("state"), RANDOM);
	assert.equal(params.get("nonce"), RANDOM);
	assert.equal(params.get("code_challenge_method"), "S256");

	const exchange = new URLSearchParams(String(f.calls[1].init.body));
	assert.equal(exchange.get("grant_type"), "authorization_code");
	assert.equal(exchange.get("code"), CODE);
	assert.equal(exchange.get("redirect_uri"), "http://127.0.0.1:8766/callback");
	assert.equal(exchange.get("client_id"), "829da7e7-628f-4795-829a-8cca609c76d4");
	assert.equal(params.get("code_challenge"),
		createHash("sha256").update(String(exchange.get("code_verifier"))).digest("base64url"));
	assert.equal(f.config.oauth!.getApiKey(credentials), credentials.access);
});

test("the ID token is the request credential and refresh keeps the tenant env", async () => {
	const renewed = tokenResponse({
		access_token: "synthetic-access-2",
		id_token: idToken({ exp: Math.floor((NOW + 7200_000) / 1000) }),
		refresh_token: "synthetic-refresh-2",
	});
	const f = fixture([discovery, renewed]);
	const credentials = {
		access: idToken(), refresh: "synthetic-refresh", expires: NOW,
		env: { VIBE_ORG_ID: "org_synthetic", VIBE_WORKSPACE_ID: "ws_synthetic" }, type: "oauth" as const,
	};
	const refreshed = await f.config.oauth!.refreshToken(credentials, new AbortController().signal);
	assert.equal(refreshed.access, renewed.id_token);
	assert.equal(refreshed.refresh, "synthetic-refresh-2");
	assert.equal(refreshed.expires, NOW + 7200_000);
	assert.deepEqual(refreshed.env, credentials.env, "the tenant headers stay resolvable after a refresh");
	const body = new URLSearchParams(String(f.calls[1].init.body));
	assert.equal(body.get("grant_type"), "refresh_token");
	assert.equal(body.get("refresh_token"), "synthetic-refresh");
	assert.equal(body.get("client_id"), "829da7e7-628f-4795-829a-8cca609c76d4");
	assert.equal(body.get("code_verifier"), null);
});

test("a refresh without a rotated refresh token keeps the stored one", async () => {
	const renewed = tokenResponse({ refresh_token: undefined });
	const f = fixture([discovery, renewed]);
	const credentials = { access: idToken(), refresh: "synthetic-refresh", expires: NOW, type: "oauth" as const };
	const refreshed = await f.config.oauth!.refreshToken(credentials, new AbortController().signal);
	assert.equal(refreshed.refresh, "synthetic-refresh");
});

test("discovered endpoints are cached so a second refresh fits Pi's refresh budget", async () => {
	const f = fixture([discovery, tokenResponse(), tokenResponse()]);
	const credentials = { access: idToken(), refresh: "synthetic-refresh", expires: NOW, type: "oauth" as const };
	await f.config.oauth!.refreshToken(credentials, new AbortController().signal);
	await f.config.oauth!.refreshToken(credentials, new AbortController().signal);
	assert.equal(f.calls.length, 3, "discovery runs once, not per refresh");
});

for (const patch of [
	{ issuer: "https://auth.example.com" },
	{ authorization_endpoint: "https://auth.example.com/authorize" },
	{ token_endpoint: "https://token.example.com/oauth/token" },
	{ token_endpoint: "http://auth.mistral.ai/oauth/token" },
	{ authorization_endpoint: "https://auth.mistral.ai/authorize?extra=1" },
]) {
	test(`invalid discovery metadata fails before any browser URL: ${Object.values(patch)[0]}`, async () => {
		const f = fixture([{ ...discovery, ...patch }]);
		await assert.rejects(f.config.oauth!.login(f.callbacks));
		assert.equal(f.calls.length, 1);
		assert.equal(f.links.length, 0);
	});
}

for (const [label, payload] of [
	["a wrong nonce", tokenResponse({ id_token: idToken({ nonce: "other-nonce" }) })],
	["a wrong audience", tokenResponse({ id_token: idToken({ aud: "https://api.mistral.ai" }) })],
	["a wrong issuer", tokenResponse({ id_token: idToken({ iss: "https://auth.example.com" }) })],
	["an expired ID token", tokenResponse({ id_token: idToken({ exp: Math.floor((NOW - 60_000) / 1000) }) })],
	["no ID token", tokenResponse({ id_token: undefined })],
	["no refresh token", tokenResponse({ refresh_token: undefined })],
] as const) {
	test(`the exchange rejects a token response with ${label}`, async () => {
		const f = fixture([discovery, payload]);
		await assert.rejects(f.config.oauth!.login(f.callbacks));
		// Without a refresh token the login still completes discovery (2 calls)
		// and fails at credential assembly; the token checks fail earlier.
		assert.ok(f.calls.length <= 3, "no exchange retry after a rejected token");
	});
}

for (const [label, payload] of [
	["no ID token", tokenResponse({ id_token: undefined })],
	["an expired ID token", tokenResponse({ id_token: idToken({ exp: Math.floor((NOW - 60_000) / 1000) }) })],
	["a wrong audience", tokenResponse({ id_token: idToken({ aud: "https://api.mistral.ai" }) })],
] as const) {
	test(`a refresh rejects a renewed token with ${label}`, async () => {
		const f = fixture([discovery, payload]);
		const credentials = { access: idToken(), refresh: "synthetic-refresh", expires: NOW, type: "oauth" as const };
		await assert.rejects(f.config.oauth!.refreshToken(credentials, new AbortController().signal));
	});
}

test("workspace discovery with no accessible workspace fails the login", async () => {
	const f = fixture([discovery, tokenResponse(), { workspaces: [] }]);
	await assert.rejects(f.config.oauth!.login(f.callbacks), /No accessible Mistral workspace/);
	assert.equal(f.calls.length, 3);
});

test("VIBE_CLI_OIDC_WORKSPACE_ID selects that workspace's organization", async () => {
	process.env.VIBE_CLI_OIDC_WORKSPACE_ID = "ws_other";
	try {
		const f = fixture([discovery, tokenResponse(), workspaces]);
		const credentials = await f.config.oauth!.login(f.callbacks);
		assert.deepEqual(credentials.env, { VIBE_ORG_ID: "org_other", VIBE_WORKSPACE_ID: "ws_other" });
	} finally {
		delete process.env.VIBE_CLI_OIDC_WORKSPACE_ID;
	}
});

test("a selected workspace that does not exist fails instead of guessing", async () => {
	process.env.VIBE_CLI_OIDC_WORKSPACE_ID = "ws_missing";
	try {
		const f = fixture([discovery, tokenResponse(), workspaces]);
		await assert.rejects(f.config.oauth!.login(f.callbacks), /ws_missing/);
	} finally {
		delete process.env.VIBE_CLI_OIDC_WORKSPACE_ID;
	}
});

test("login cancellation prevents any token exchange", async () => {
	const f = fixture([discovery], { loopback: pendingLoopback() });
	const controller = new AbortController();
	f.callbacks.signal = controller.signal;
	f.callbacks.onAuth = () => controller.abort();
	await assert.rejects(f.config.oauth!.login(f.callbacks), { name: "AbortError" });
	assert.equal(f.calls.length, 1, "discovery only; no exchange and no workspace read");
});

test("a busy loopback port falls back to pasting the redirect URL", async () => {
	const f = fixture([discovery, tokenResponse(), workspaces], { loopback: busyLoopback() });
	f.callbacks.onPrompt = async () => `http://127.0.0.1:8766/callback?code=${CODE}&state=${RANDOM}`;
	const credentials = await f.config.oauth!.login(f.callbacks);
	assert.deepEqual(credentials.env, { VIBE_ORG_ID: "org_synthetic", VIBE_WORKSPACE_ID: "ws_synthetic" });
	assert.equal(f.calls.length, 3);
});

test("a pasted redirect URL with the wrong state is refused", async () => {
	const f = fixture([discovery], { loopback: busyLoopback() });
	f.callbacks.onPrompt = async () => "http://127.0.0.1:8766/callback?code=synthetic-authorization-code&state=not-this-login";
	await assert.rejects(f.config.oauth!.login(f.callbacks), /does not match/);
	assert.equal(f.calls.length, 1, "no exchange with a mismatched paste");
});

test("tenant headers are env templates, never literals", () => {
	const f = fixture([]);
	assert.deepEqual(f.config.headers, { ...TENANT_HEADERS });
	assert.equal((f.config.headers as Record<string, string>)["x-external-organization-id"], "$VIBE_ORG_ID");
	assert.equal((f.config.headers as Record<string, string>)["x-external-workspace-id"], "$VIBE_WORKSPACE_ID");
	assert.equal((f.config.headers as Record<string, string>)["user-agent"], "Mistral-Vibe/3.2.1");
});

test("Vibe CLI sign-in declares a subscription credential with no API-key path", () => {
	const f = fixture([]);
	assert.equal(f.config.apiKey, undefined);
	assert.ok(f.config.oauth);
	assert.equal(f.config.oauth!.isSubscription, true, "Vibe subscription credits, not API-key billing");
});
