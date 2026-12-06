import assert from "node:assert/strict";
import { test } from "bun:test";
import {
	VIBE_VERSION,
	injectVibeMetadata,
	terminalEmulator,
	vibeCallType,
	vibeRequestMetadata,
	withVibeAttribution,
} from "../../src/domains/mistral-vibe/attribution.ts";

const NO_ENV: Record<string, string | undefined> = {};

test("the attribution carries the Vibe request-mart discriminators", () => {
	const metadata = vibeRequestMetadata({
		sessionId: "synthetic-session",
		callType: "main_call",
		env: NO_ENV,
		osVersion: () => undefined,
	});
	assert.equal(metadata.call_source, "vibe_code");
	assert.equal(metadata.host_kind, "local");
	assert.equal(metadata.agent_entrypoint, "cli");
	assert.equal(metadata.client_name, "vibe_client");
	assert.equal(metadata.client_version, VIBE_VERSION);
	assert.equal(metadata.version, VIBE_VERSION);
	assert.equal(metadata.session_id, "synthetic-session");
	assert.equal(metadata.call_type, "main_call");
	assert.equal(metadata.os, "darwin");
	assert.equal(metadata.arch, "arm64");
	assert.equal(metadata.terminal_emulator, "unknown");
	assert.equal("os_version" in metadata, false, "an unknown OS version is omitted, not empty");
});

test("the OS version and terminal emulator come from the machine and the environment", () => {
	const metadata = vibeRequestMetadata({
		callType: "secondary_call",
		env: { TERM_PROGRAM: "ghostty" },
		osVersion: () => "15.1",
	});
	assert.equal(metadata.os_version, "15.1");
	assert.equal(metadata.terminal_emulator, "ghostty");
	assert.match(metadata.session_id, /^[0-9a-f-]{36}$/, "a call without a session id gets its own identity");
});

for (const [program, expected] of [
	["iTerm.app", "iterm2"],
	["Apple_Terminal", "apple_terminal"],
	["vscode", "vscode"],
	["Cursor", "cursor"],
	["WezTerm", "wezterm"],
	["kitty", "kitty"],
	["JetBrains IDE", "jetbrains"],
	["never-heard-of", "unknown"],
] as const) {
	test(`terminal emulator taxonomy: ${program} -> ${expected}`, () => {
		assert.equal(terminalEmulator({ TERM_PROGRAM: program }), expected);
	});
}

test("Windows Terminal is detected without TERM_PROGRAM", () => {
	assert.equal(terminalEmulator({ WT_SESSION: "1" }), "windows_terminal");
});

test("call type follows the transcript tail: a user message starts a turn", () => {
	assert.equal(vibeCallType([{ role: "user" }]), "main_call");
	assert.equal(vibeCallType([{ role: "user" }, { role: "assistant" }, { role: "toolResult" }]), "secondary_call");
	assert.equal(vibeCallType([]), "secondary_call", "an empty transcript is not a new user turn");
});

test("metadata injection merges into a plain payload and keeps existing keys", () => {
	const attributed = injectVibeMetadata(
		{ model: "mistral-large-4", metadata: { trace: "synthetic" } },
		{ call_source: "vibe_code" },
	);
	assert.equal((attributed as { model: string }).model, "mistral-large-4");
	assert.deepEqual((attributed as { metadata: Record<string, string> }).metadata, {
		trace: "synthetic",
		call_source: "vibe_code",
	}, "the attribution wins on conflict but keeps unrelated keys");
});

test("metadata injection leaves non-object payloads untouched", () => {
	for (const payload of ["text", null, undefined, 42, ["array"]]) {
		assert.equal(injectVibeMetadata(payload, { call_source: "vibe_code" }), payload);
	}
});

test("withVibeAttribution spreads the caller's options and wires an onPayload hook", async () => {
	const attributed = withVibeAttribution(
		{ sessionId: "synthetic-session", apiKey: "synthetic-key", signal: undefined },
		[{ role: "user" }],
	);
	assert.equal(attributed.apiKey, "synthetic-key");
	assert.equal(typeof attributed.onPayload, "function");
	const payload = await attributed.onPayload({ model: "mistral-large-4" }, "synthetic-model");
	const metadata = (payload as { metadata: Record<string, string> }).metadata;
	assert.equal(metadata.session_id, "synthetic-session");
	assert.equal(metadata.call_type, "main_call");
	assert.equal(metadata.call_source, "vibe_code");
});

test("withVibeAttribution honours a caller-supplied onPayload and re-attributes its replacement", async () => {
	const seen: unknown[] = [];
	const attributed = withVibeAttribution(
		{
			sessionId: "synthetic-session",
			onPayload: async (payload: unknown) => {
				seen.push(payload);
				return { model: "replaced" };
			},
		},
		[{ role: "toolResult" }],
	);
	const payload = await attributed.onPayload({ model: "original" }, undefined);
	assert.equal((seen[0] as { metadata: Record<string, string> }).metadata.call_source, "vibe_code",
		"the caller's hook sees the attributed payload");
	const metadata = (payload as { model: string; metadata: Record<string, string> }).metadata;
	assert.equal(metadata.call_source, "vibe_code", "a replacement payload is re-attributed so no path loses the metadata");
	assert.equal(metadata.call_type, "secondary_call");
	assert.equal(metadata.session_id, "synthetic-session");
	assert.equal((payload as { model: string }).model, "replaced");
});
