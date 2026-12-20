import assert from "node:assert/strict";
import { test, spyOn } from "bun:test";
import {
	createAssistantMessageEventStream, getModels, normalizeContext,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import claude from "../../src/domains/claude/index.ts";
import spettro from "../../src/domains/spettro/index.ts";
import mistral from "../../src/domains/mistral/index.ts";
import mistralVibe from "../../src/domains/mistral-vibe/index.ts";
import copilot from "../../src/domains/copilot/index.ts";
import codex from "../../src/domains/codex/index.ts";
import agy from "../../src/domains/agy/index.ts";
import { createProviderConfig } from "../../src/domains/claude/provider.ts";
import { createSpettroProvider } from "../../src/domains/spettro/provider.ts";
import { createMistralProvider } from "../../src/domains/mistral/provider.ts";
import { createMistralVibeProvider, TENANT_HEADERS } from "../../src/domains/mistral-vibe/provider.ts";
import { createCodexProvider } from "../../src/domains/codex/provider.ts";
import { createAgyProvider } from "../../src/domains/agy/provider.ts";
import manifest from "../../package.json" with { type: "json" };

function fakePi() {
	const providers = new Map<string, ProviderConfig>();
	const pi = {
		on: () => () => {},
		registerProvider: (id: string, config: ProviderConfig) => {
			assert.ok(!providers.has(id), `duplicate provider ${id}`);
			providers.set(id, config);
		},
	} as unknown as ExtensionAPI;
	return { pi, providers };
}

for (const [name, entry, id] of [
	["claude", claude, "claude-subscription"],
	["codex", codex, "codex-subscription"],
	["agy", agy, "agy-subscription"],
	["spettro", spettro, "spettro"],
	["mistral", mistral, "mistral"],
	["mistral-vibe", mistralVibe, "mistral-vibe"],
	["copilot", copilot, "copilot-vscode"],
] as const) {
	test(`${name} can register independently without network or other providers`, () => {
		const f = fakePi();
		const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => { throw new Error("Unexpected network at registration"); }, { preconnect: () => { throw new Error("Unexpected preconnect"); } }));
		try {
			entry(f.pi);
			assert.deepEqual([...f.providers.keys()], [id]);
			assert.equal(network.mock.calls.length, 0);
		} finally { network.mockRestore(); }
	});
}

test("all domains coexist without replacing non-Mistral built-in providers or sharing provider IDs", () => {
	const f = fakePi();
	claude(f.pi); codex(f.pi); agy(f.pi); spettro(f.pi); mistral(f.pi); mistralVibe(f.pi); copilot(f.pi);
	assert.deepEqual([...f.providers.keys()], [
		"claude-subscription", "codex-subscription", "agy-subscription", "spettro", "mistral", "mistral-vibe", "copilot-vscode",
	]);
	for (const builtIn of ["openai", "openai-codex", "anthropic", "google", "github-copilot"]) {
		assert.ok(!f.providers.has(builtIn), `${builtIn} stays Pi's own`);
	}
});

test("sign-in is the only credential path: no registered provider declares API-key configuration", () => {
	const f = fakePi();
	claude(f.pi); codex(f.pi); agy(f.pi); spettro(f.pi); mistral(f.pi); mistralVibe(f.pi); copilot(f.pi);
	for (const [id, config] of f.providers) {
		assert.equal(config.apiKey, undefined, `${id} must not declare an apiKey`);
		assert.ok(config.oauth, `${id} must offer a sign-in`);
		if (id === "mistral-vibe") {
			assert.deepEqual(config.headers, TENANT_HEADERS, "mistral-vibe declares only Vibe tenant headers + UA");
		} else {
			assert.equal(config.headers, undefined, `${id} must not override request headers`);
		}
	}
});

test("the Mistral Vibe domain offers Pi's Mistral catalog", () => {
	const f = fakePi();
	mistralVibe(f.pi);
	const ids = (f.providers.get("mistral-vibe")!.models ?? []).map((m) => m.id);
	for (const builtIn of getModels("mistral").map((m) => m.id)) {
		assert.ok(ids.includes(builtIn), `built-in model ${builtIn} must be included`);
	}
	assert.ok(ids.includes("mistral-large-4"), "Mistral Large 4 stays available");
	assert.ok(ids.includes("zai-glm-5-3"), "the GLM models the sign-in key answers are listed");
});

test("the Codex domain reuses Pi's Codex catalog and the Codex responses API", () => {
	const f = fakePi();
	codex(f.pi);
	const config = f.providers.get("codex-subscription")!;
	assert.equal(config.api, "openai-codex-responses");
	assert.ok((config.models ?? []).length > 0);
	assert.ok((config.models ?? []).every((m) => (m.api ?? "openai-codex-responses") === "openai-codex-responses"));
});

test("manifest loads all domain entry points", () => {
	assert.deepEqual(manifest.pi.extensions, [
		"./src/domains/claude/index.ts", "./src/domains/codex/index.ts", "./src/domains/agy/index.ts",
		"./src/domains/spettro/index.ts", "./src/domains/mistral/index.ts", "./src/domains/mistral-vibe/index.ts",
		"./src/domains/copilot/index.ts", "./src/domains/apple-foundation/index.ts", "./src/domains/decision-router/index.ts",
	]);
	assert.equal(manifest.packageManager, "bun@1.4.3");
});

for (const name of ["claude", "codex", "agy", "spettro", "mistral"] as const) {
	test(`${name} preserves caller context/options and delegates the original event stream`, () => {
		const stream = createAssistantMessageEventStream();
		stream.end();
		const captured: Parameters<NonNullable<ProviderConfig["streamSimple"]>>[] = [];
		const streamSimple: NonNullable<ProviderConfig["streamSimple"]> = (...args) => { captured.push(args); return stream; };
		const config = name === "claude" ? createProviderConfig({ models: [], streamSimple, env: {} })
			: name === "codex" ? createCodexProvider({ models: [], streamSimple })
			: name === "agy" ? createAgyProvider({ streamSimple, env: {} })
			: name === "spettro" ? createSpettroProvider({ streamSimple, env: {} })
			: createMistralProvider({ models: [], streamSimple });
		const context = normalizeContext({ systemPrompt: "Synthetic system instructions", messages: [{ role: "user", content: "synthetic prompt", timestamp: 0 }] });
		const before = structuredClone(context.messages);
		const options: SimpleStreamOptions = { signal: new AbortController().signal, apiKey: "synthetic-token", onPayload: async () => undefined };
		const model = getModels("anthropic")[0];
		assert.equal(config.streamSimple!(model, context, options), stream);
		assert.equal(captured[0][1], context);
		assert.equal(captured[0][2], options);
		assert.deepEqual(context.messages, before);
		assert.equal(config.headers, undefined);
	});
}

test("mistral-vibe preserves caller context, delegates stream, and attaches Vibe attribution via onPayload", async () => {
	const stream = createAssistantMessageEventStream();
	stream.end();
	const captured: Parameters<NonNullable<ProviderConfig["streamSimple"]>>[] = [];
	const streamSimple: NonNullable<ProviderConfig["streamSimple"]> = (...args) => { captured.push(args); return stream; };
	const config = createMistralVibeProvider({ models: [], streamSimple });
	const context = normalizeContext({ systemPrompt: "Synthetic system instructions", messages: [{ role: "user", content: "synthetic prompt", timestamp: 0 }] });
	const before = structuredClone(context.messages);
	const options: SimpleStreamOptions = { signal: new AbortController().signal, apiKey: "synthetic-token", onPayload: async () => undefined };
	const model = getModels("mistral")[0];
	assert.equal(config.streamSimple!(model, context, options), stream);
	assert.equal(captured[0][1], context);
	assert.equal(captured[0][2]!.apiKey, "synthetic-token");
	assert.equal(captured[0][2]!.signal, options.signal);
	assert.equal(typeof captured[0][2]!.onPayload, "function");
	assert.deepEqual(context.messages, before);
	assert.deepEqual(config.headers, TENANT_HEADERS);
});

test("every domain's registered config is complete enough for Pi to use", () => {
	const f = fakePi();
	claude(f.pi); codex(f.pi); agy(f.pi); spettro(f.pi); mistral(f.pi); mistralVibe(f.pi); copilot(f.pi);
	for (const [id, config] of f.providers) {
		assert.equal(typeof config.name, "string", `${id} needs a name`);
		assert.ok((config.name as string).length > 0, `${id} needs a non-empty name`);
		assert.equal(typeof config.api, "string", `${id} needs an api id`);
		if (id !== "mistral") {
			assert.ok(Array.isArray(config.models) && config.models.length > 0, `${id} needs at least one model`);
		}
		assert.equal(typeof config.streamSimple, "function", `${id} needs streamSimple`);
		const oauth = config.oauth;
		assert.ok(oauth, `${id} needs oauth`);
		for (const hook of ["login", "refreshToken", "getApiKey"] as const) {
			assert.equal(typeof oauth[hook], "function", `${id} oauth.${hook} must be callable`);
		}
		assert.ok(oauth.isSubscription === undefined || typeof oauth.isSubscription === "boolean",
			`${id} isSubscription must be a boolean when present`);
		assert.doesNotThrow(() => new URL(String(config.baseUrl)), `${id} baseUrl must be a URL`);
	}
});

test("the subscription domains declare isSubscription and the API-key domain omits it", () => {
	const f = fakePi();
	claude(f.pi); codex(f.pi); agy(f.pi); spettro(f.pi); mistral(f.pi); mistralVibe(f.pi); copilot(f.pi);
	for (const id of ["claude-subscription", "codex-subscription", "agy-subscription", "spettro", "mistral-vibe", "copilot-vscode"]) {
		assert.equal(f.providers.get(id)!.oauth!.isSubscription, true, `${id} is subscription sign-in`);
	}
	assert.equal(f.providers.get("mistral")!.oauth!.isSubscription, undefined,
		"mistral Console sign-in is API-key, so it must not claim a subscription");
});

test("each domain initially exposes a catalog or a guarded placeholder", () => {
	const f = fakePi();
	claude(f.pi); codex(f.pi); agy(f.pi); spettro(f.pi); mistral(f.pi); mistralVibe(f.pi); copilot(f.pi);
	for (const [id, config] of f.providers) {
		if (id === "mistral") continue; // inherits Pi's built-in mistral catalog
		const models = config.models ?? [];
		assert.ok(models.length > 0, `${id} must list at least one model`);
		for (const model of models) {
			assert.equal(typeof model.id, "string", `${id} has a model without an id`);
			assert.ok((model.id as string).length > 0, `${id} has an empty model id`);
		}
	}
	assert.deepEqual((f.providers.get("agy-subscription")!.models ?? []).map((m) => m.id), ["agy-catalog-loading"]);
	assert.deepEqual((f.providers.get("spettro")!.models ?? []).map((m) => m.id), ["spettro-catalog-loading"]);
	assert.deepEqual((f.providers.get("copilot-vscode")!.models ?? []).map((m) => m.id), ["copilot-catalog-loading"]);
});

test("each index returns a live Pi event stream from streamSimple", () => {
	const bogus = { id: "synthetic-model", api: "synthetic", provider: "synthetic", name: "synthetic", baseUrl: "http://127.0.0.1:1/synthetic" };
	const context = normalizeContext({ messages: [{ role: "user", content: "synthetic", timestamp: 0 }] });
	const options = { apiKey: "synthetic-key" } as SimpleStreamOptions;

	for (const [name, entry] of [["codex", codex], ["spettro", spettro], ["mistral", mistral], ["mistral-vibe", mistralVibe], ["claude", claude]] as const) {
		const f = fakePi();
		entry(f.pi);
		const config = [...f.providers.values()][0]!;
		const model = { ...bogus, id: "synthetic-model-not-a-placeholder", api: config.api };
		const stream = config.streamSimple!(model as never, context, options) as unknown as Record<string, unknown>;
		assert.ok(stream, `${name} must return a stream`);
		assert.equal(typeof (stream as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator], "function",
			`${name} must return an async-iterable event stream`);
		for (const key of ["finalResultPromise", "isComplete"]) {
			assert.ok(key in stream, `${name} stream must expose ${key}, which Pi consumes`);
		}
	}

	const f = fakePi();
	agy(f.pi);
	assert.throws(
		() => f.providers.get("agy-subscription")!.streamSimple!({ ...bogus, id: "agy-catalog-loading" } as never, context, options),
		/catalog not loaded/,
		"the Antigravity placeholder must refuse to infer",
	);
	const f2 = fakePi();
	spettro(f2.pi);
	assert.throws(
		() => f2.providers.get("spettro")!.streamSimple!({ ...bogus, id: "spettro-catalog-loading" } as never, context, options),
		/catalog not loaded/,
		"the Spettro placeholder must refuse to infer",
	);
});
