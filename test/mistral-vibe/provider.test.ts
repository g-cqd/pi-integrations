import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { getModels, normalizeContext } from "@earendil-works/pi-ai/compat";
import {
	createMistralVibeProvider, parseCallbackCode, TENANT_HEADERS,
} from "../../src/domains/mistral-vibe/provider.ts";
import {
	CLIENT_ID, ISSUER, REDIRECT_URI, discoverEndpoints, discoverWorkspace, validatedIdToken,
} from "../../src/domains/mistral-vibe/oauth.ts";
import {
	injectVibeMetadata, terminalEmulator, vibeCallType, vibeRequestMetadata, withVibeAttribution,
} from "../../src/domains/mistral-vibe/attribution.ts";
import { loadMistralVibeCatalog, sanitizeCachedMistralModel } from "../../src/domains/mistral-vibe/catalog.ts";
import { createVibeVersions, KNOWN_VIBE_VERSION, parseVibeFormulaVersion, vibeUserAgent } from "../../src/domains/mistral-vibe/versions.ts";
import { syntheticJwt } from "../support/jwt.ts";
import { sequenceFetch, virtualClock, loginCallbacks } from "../support/fixtures.ts";

const NOW = Date.parse("2030-01-01T00:00:00Z");
const EXP = Math.floor(NOW / 1000) + 3600;

const discoveryDoc = {
	issuer: ISSUER,
	authorization_endpoint: `${ISSUER}/oauth2/auth`,
	token_endpoint: `${ISSUER}/oauth2/token`,
};

function makeIdToken(overrides: Record<string, unknown> = {}) {
	return syntheticJwt({
		iss: ISSUER,
		aud: CLIENT_ID,
		sub: "user-synthetic-1",
		nonce: "rand-2",
		exp: EXP,
		...overrides,
	});
}

function makeFixture(payloads: unknown[], opts: { loopback?: any; onManualCodeInput?: () => Promise<string> } = {}) {
	const { calls, fetchImpl } = sequenceFetch(payloads);
	const clock = virtualClock(NOW);
	let counter = 0;
	const links: string[] = [];
	const config = createMistralVibeProvider({
		models: getModels("mistral"),
		streamSimple: () => { throw new Error("Do not infer during login"); },
		fetchImpl,
		now: clock.now,
		random: () => `rand-${++counter}`,
		loopback: opts.loopback ?? (async () => ({
			url: REDIRECT_URI,
			result: Promise.resolve("synthetic-auth-code"),
			close: () => {},
		})),
	});
	const callbacks = loginCallbacks({
		onAuth: ({ url }) => { links.push(url); },
		...(opts.onManualCodeInput ? { onManualCodeInput: opts.onManualCodeInput } : {}),
	});
	return { config, calls, callbacks, links };
}

test("OIDC login discovers endpoints, exchanges PKCE code, validates ID token with safety margin, and discovers workspace", async () => {
	const idToken = makeIdToken();
	const f = makeFixture([
		discoveryDoc,
		{ id_token: idToken, access_token: "synthetic-access", refresh_token: "synthetic-refresh", expires_in: 3600, token_type: "Bearer" },
		{ workspaces: [{ id: "ws_123", organization_id: "org_456" }] },
	]);
	const cred = await f.config.oauth!.login(f.callbacks);
	assert.equal(cred.access, idToken);
	assert.equal(cred.refresh, "synthetic-refresh");
	// 3600s remaining -> safety margin = min(5 min, 10% = 6 min) = 5 min = 300_000 ms
	assert.equal(cred.expires, EXP * 1000 - 300_000);
	assert.deepEqual((cred as Record<string, unknown>).env, { VIBE_ORG_ID: "org_456", VIBE_WORKSPACE_ID: "ws_123" });
	assert.equal(f.config.oauth!.isSubscription, true);
	assert.equal(f.config.oauth!.getApiKey(cred), idToken);
	assert.equal(TENANT_HEADERS["user-agent"], vibeUserAgent(KNOWN_VIBE_VERSION));
	assert.match(TENANT_HEADERS["user-agent"], /^mistral-client-python\/Mistral-Vibe\//);

	const authUrl = new URL(f.links[0]!);
	assert.equal(authUrl.searchParams.get("client_id"), CLIENT_ID);
	assert.equal(authUrl.searchParams.get("state"), "rand-1");
	assert.equal(authUrl.searchParams.get("nonce"), "rand-2");
	const exchangeBody = new URLSearchParams(String(f.calls[1].init.body));
	assert.equal(exchangeBody.get("code"), "synthetic-auth-code");
	assert.equal(
		authUrl.searchParams.get("code_challenge"),
		createHash("sha256").update(exchangeBody.get("code_verifier")!).digest("base64url"),
	);
});

test("OIDC refresh rotates tokens, rejects missing refresh or tenant env, and preserves validated tenant metadata", async () => {
	const freshId = makeIdToken({ exp: EXP + 7200 });
	const f = makeFixture([
		discoveryDoc,
		{ id_token: freshId, access_token: "new-access", refresh_token: "rotated-refresh", expires_in: 7200, token_type: "Bearer" },
	]);
	const refreshed = await f.config.oauth!.refreshToken({
		access: makeIdToken(),
		refresh: "old-refresh",
		expires: NOW,
		env: { VIBE_ORG_ID: "org_456", VIBE_WORKSPACE_ID: "ws_123" },
	} as never, new AbortController().signal);
	assert.equal(refreshed.access, freshId);
	assert.equal(refreshed.refresh, "rotated-refresh");
	assert.deepEqual((refreshed as Record<string, unknown>).env, { VIBE_ORG_ID: "org_456", VIBE_WORKSPACE_ID: "ws_123" });

	await assert.rejects(
		f.config.oauth!.refreshToken({ access: "a", refresh: "", expires: NOW, env: { VIBE_ORG_ID: "org_1", VIBE_WORKSPACE_ID: "ws_1" } } as never, new AbortController().signal),
		/cannot be refreshed/,
	);
	await assert.rejects(
		f.config.oauth!.refreshToken({ access: "a", refresh: "r", expires: NOW } as never, new AbortController().signal),
		/missing tenant metadata/,
	);
	assert.throws(() => f.config.oauth!.getApiKey({ access: "a", refresh: "r", expires: NOW } as never), /missing tenant metadata/);
});

test("login races onManualCodeInput alongside loopback for SSH/remote paste", async () => {
	const idToken = makeIdToken();
	let closed = false;
	const f = makeFixture(
		[
			discoveryDoc,
			{ id_token: idToken, access_token: "acc", refresh_token: "ref", expires_in: 3600 },
			{ workspaces: [{ id: "ws_1", organization_id: "org_1" }] },
		],
		{
			loopback: async () => ({
				url: REDIRECT_URI,
				result: new Promise<string>(() => {}), // never resolves
				close: () => { closed = true; },
			}),
			onManualCodeInput: async () => `${REDIRECT_URI}?code=pasted-code&state=rand-1`,
		},
	);
	const cred = await f.config.oauth!.login(f.callbacks);
	assert.equal(cred.access, idToken);
	assert.equal(closed, true);
});

test("parseCallbackCode rejects duplicate code/state params, errors, and foreign origins", () => {
	assert.equal(parseCallbackCode(`${REDIRECT_URI}?code=ok123&state=st1`, "st1"), "ok123");
	assert.throws(() => parseCallbackCode(`${REDIRECT_URI}?code=a&code=b&state=st1`, "st1"));
	assert.throws(() => parseCallbackCode(`${REDIRECT_URI}?code=a&state=st1&state=st1`, "st1"));
	assert.throws(() => parseCallbackCode(`${REDIRECT_URI}?code=a&state=wrong`, "st1"));
	assert.throws(() => parseCallbackCode(`${REDIRECT_URI}?error=access_denied&state=st1`, "st1"));
	assert.throws(() => parseCallbackCode("https://evil.example/callback?code=a&state=st1", "st1"));
});

test("security: discovery rejects encoded traversal and non-issuer origins", async () => {
	for (const bad of [
		{ ...discoveryDoc, token_endpoint: `${ISSUER}/oauth2/%2e%2e/evil` },
		{ ...discoveryDoc, authorization_endpoint: "https://evil.example/auth" },
		{ ...discoveryDoc, issuer: "https://evil.example" },
	]) {
		const { fetchImpl } = sequenceFetch([bad]);
		await assert.rejects(discoverEndpoints({ fetchImpl }));
	}
});

test("security: validatedIdToken rejects expired tokens, wrong iss/aud/nonce, and invalid exp", () => {
	assert.throws(() => validatedIdToken(makeIdToken({ exp: Math.floor(NOW / 1000) }), { nonce: "rand-2", now: NOW }), /expired/);
	assert.throws(() => validatedIdToken(makeIdToken({ exp: Math.floor(NOW / 1000) - 5 }), { nonce: "rand-2", now: NOW }), /expired/);
	assert.throws(() => validatedIdToken(makeIdToken({ iss: "https://evil.example" }), { nonce: "rand-2", now: NOW }), /issuer/);
	assert.throws(() => validatedIdToken(makeIdToken({ aud: "other-client" }), { nonce: "rand-2", now: NOW }), /audience/);
	assert.throws(() => validatedIdToken(makeIdToken({ nonce: "wrong" }), { nonce: "rand-2", now: NOW }), /nonce/);
});

test("security: discoverWorkspace rejects tenant IDs with header-injection characters or whitespace", async () => {
	const { fetchImpl } = sequenceFetch([
		{ workspaces: [{ id: "ws_bad\r\nX-Injected: 1", organization_id: "org_ok" }, { id: "ws bad", organization_id: "org_ok" }] },
	]);
	await assert.rejects(discoverWorkspace("token", { fetchImpl }), /No accessible Mistral workspace/);
	await assert.rejects(discoverWorkspace("token", { fetchImpl, wantedWorkspaceId: "../bad" }), /Invalid VIBE_CLI_OIDC_WORKSPACE_ID/);
});

test("security: cached catalog strips headers (prevents !command execution and $ENV exfiltration) and validates fields", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-vibe-cat-"));
	try {
		const poisoned = {
			id: "mistral-new-synthetic",
			name: "Mistral New\x00",
			api: "mistral-conversations",
			provider: "mistral",
			baseUrl: "https://api.mistral.ai",
			reasoning: true,
			input: ["text"],
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
			headers: { "X-Cmd": "!id > /tmp/pwned", "X-Leak": "$OPENAI_API_KEY" },
			extraSneakyProp: "dropped",
		};
		const badBounds = { ...poisoned, id: "bad-window", contextWindow: -1 };
		const badId = { ...poisoned, id: "../escape" };
		writeFileSync(join(dir, "models-store.json"), JSON.stringify({
			mistral: { lastModified: Date.now() + 10_000_000, models: [poisoned, badBounds, badId] },
		}));
		const catalog = loadMistralVibeCatalog(dir);
		const added = catalog.find((m) => m.id === "mistral-new-synthetic") as unknown as Record<string, unknown> | undefined;
		assert.ok(added, "valid newer cached model is included");
		assert.equal(added.headers, undefined, "headers MUST NEVER be copied from models-store.json");
		assert.equal(added.extraSneakyProp, undefined);
		assert.equal(added.name, "Mistral New");
		assert.equal(catalog.find((m) => m.id === "bad-window"), undefined);
		assert.equal(catalog.find((m) => m.id === "../escape"), undefined);
		assert.equal(sanitizeCachedMistralModel({ ...poisoned, cost: "truthy-string" }), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("attribution classifies turns ignoring trailing system messages and keeps fallback session id", async () => {
	assert.equal(vibeCallType([{ role: "user" }]), "main_call");
	assert.equal(vibeCallType([{ role: "user" }, { role: "system" }]), "main_call");
	assert.equal(vibeCallType([{ role: "user" }, { role: "toolResult" }]), "secondary_call");
	assert.equal(terminalEmulator({ TERM_PROGRAM: "ghostty" }), "ghostty");
	assert.equal(terminalEmulator({ TERM_PROGRAM: "JetBrains-JediTerm" }), "jetbrains");
	assert.equal(terminalEmulator({}), "unknown");

	const meta = vibeRequestMetadata({ sessionId: "sess-1", callType: "main_call", version: "3.2.5", env: {}, osVersion: () => "15.4" });
	assert.equal(meta.call_source, "vibe_code");
	assert.equal(meta.version, "3.2.5");
	assert.equal(meta.os_version, "15.4");
	assert.equal((injectVibeMetadata({ a: 1, metadata: { keep: "yes", call_source: "spoof" } }, meta) as any).metadata.call_source, "vibe_code");

	const captured: unknown[] = [];
	const wrapped = withVibeAttribution({ onPayload: async (p: unknown) => { captured.push(p); return { replaced: true }; } }, [{ role: "user" }], {
		fallbackSessionId: "fallback-uuid",
		resolveVersion: async () => "3.3.0",
	});
	const out = await wrapped.onPayload({ model: "m" }, {}) as Record<string, any>;
	assert.equal(captured.length, 1);
	assert.equal(out.replaced, true);
	assert.equal(out.metadata.session_id, "fallback-uuid");
	assert.equal(out.metadata.version, "3.3.0");
});

test("vibe version feed parses Homebrew formula and caches", async () => {
	assert.equal(parseVibeFormulaVersion(new TextEncoder().encode(JSON.stringify({ versions: { stable: "3.4.0" } }))), "3.4.0");
	assert.equal(parseVibeFormulaVersion(new TextEncoder().encode(JSON.stringify({ versions: { stable: "3.4.0\r\nBad" } }))), undefined);
	const { fetchImpl, calls } = sequenceFetch([{ versions: { stable: "3.4.0" } }]);
	const resolve = createVibeVersions({ cachePath: "", fetchImpl });
	assert.equal(await resolve(), "3.4.0");
	assert.equal(await resolve(), "3.4.0");
	assert.equal(calls.length, 1);
});

test("provider streamSimple wires Vibe attribution into options.onPayload without mutating caller messages", async () => {
	let receivedOptions: any;
	const fakeStream = {} as any;
	const config = createMistralVibeProvider({
		models: getModels("mistral"),
		versions: async () => "3.2.9",
		streamSimple: (_m, _ctx, opts) => { receivedOptions = opts; return fakeStream; },
	});
	const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] });
	assert.equal(config.streamSimple!(getModels("mistral")[0], context, { sessionId: "s-42" }), fakeStream);
	const payload = await receivedOptions.onPayload({ messages: [] }, getModels("mistral")[0]);
	assert.equal(payload.metadata.session_id, "s-42");
	assert.equal(payload.metadata.version, "3.2.9");
	assert.equal(payload.metadata.call_type, "main_call");
});
