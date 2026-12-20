import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import {
	createKeptVersion, createRemoteVersion, isPlainVersion, VERSION_FRESH_MS, VERSION_RETRY_MS,
} from "../../src/shared/remote-version.ts";
import { decodeBundledSecret, decodeLayered, encodeLayered } from "../../src/domains/agy/bundled-secret.ts";
import { createAutomaticSecretResolver } from "../../src/domains/agy/secret-resolver.ts";
import { parseAgyStableVersion } from "../../src/domains/agy/versions.ts";
import { parseClaudeReleaseVersion } from "../../src/domains/claude/versions.ts";
import { parseCodexNpmVersion } from "../../src/domains/codex/versions.ts";
import { toGeminiToolParameters } from "../../src/domains/agy/tool-schema.ts";
import { AgyConversation } from "../../src/domains/agy/stream.ts";
import { createInteractionTracker } from "../../src/domains/copilot/protocol.ts";
import { sequenceFetch } from "../support/fixtures.ts";

test("isPlainVersion accepts plain dotted numeric versions and rejects header-smuggling strings", () => {
	for (const ok of ["1.0", "1.5.26", "2.1.339", "0.174.0", "1.2.3.4"]) {
		assert.equal(isPlainVersion(ok), true, ok);
	}
	for (const bad of ["", "1", "1.2.3.4.5", "1.2-beta", "1.2\r\nX-Evil: 1", "1.2 ", "v1.2.3", "1234567.0", null, 123]) {
		assert.equal(isPlainVersion(bad), false, String(bad));
	}
});

test("createKeptVersion caches hourly, persists across instances, and backs off 5m on error", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ver-"));
	const cachePath = join(dir, "test-version.json");
	try {
		let nowMs = 1_800_000_000_000;
		let reads = 0;
		let next: string | undefined = "2.5.1";
		const opts = {
			cachePath,
			isUsable: isPlainVersion,
			fallback: "1.0.0",
			now: () => nowMs,
			read: async () => { reads++; return next; },
		};
		const keeper = createKeptVersion(opts);
		assert.equal(await keeper(), "2.5.1");
		assert.equal(await keeper(), "2.5.1");
		assert.equal(reads, 1, "fresh cache skips network");

		// Second instance reads the persisted cache without hitting network.
		const keeper2 = createKeptVersion(opts);
		assert.equal(await keeper2(), "2.5.1");
		assert.equal(reads, 1);

		// Expire after 1h; simulate feed failure -> returns stale & backs off for 5m.
		nowMs += VERSION_FRESH_MS + 1;
		next = undefined;
		assert.equal(await keeper(), "2.5.1");
		assert.equal(reads, 2);
		assert.equal(await keeper(), "2.5.1");
		assert.equal(reads, 2, "within 5m retry backoff");

		nowMs += VERSION_RETRY_MS + 1;
		next = "2.6.0";
		assert.equal(await keeper(), "2.6.0");
		assert.equal(reads, 3);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("createRemoteVersion refuses redirects and oversized bodies and falls back safely", async () => {
	const resolver = createRemoteVersion({
		service: "https://example.test/version",
		fallback: "1.0.0",
		limit: 8,
		extract: (bytes) => new TextDecoder().decode(bytes).trim(),
		fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
			assert.equal(init?.redirect, "error");
			return new Response("1.2.3.4.5.6.7.8.9.0", { status: 200 });
		}) as typeof fetch,
	});
	assert.equal(await resolver(), "1.0.0");
});

test("provider version extractors parse real feed shapes", () => {
	assert.equal(parseAgyStableVersion(new TextEncoder().encode("<html>Stable Version: 1.5.26</html>")), "1.5.26");
	assert.equal(parseClaudeReleaseVersion(new TextEncoder().encode("2.1.339\n")), "2.1.339");
	assert.equal(parseCodexNpmVersion(new TextEncoder().encode(JSON.stringify({ version: "0.174.0" }))), "0.174.0");
});

test("bundled agy secret codec round-trips and decodes a valid Google Desktop secret shape without plaintext in source", () => {
	const keys = [0x1234_5678_9abc_def0n, 0xfedc_ba98_7654_3210n];
	const sample = new TextEncoder().encode("synthetic-secret-payload-value");
	const encoded = encodeLayered(sample, keys);
	assert.notDeepEqual(encoded, sample);
	assert.deepEqual(decodeLayered(encoded, keys), sample);

	const decoded = decodeBundledSecret();
	assert.match(decoded, /^GOCSPX-[A-Za-z0-9_-]{20,64}$/);
});

test("automatic secret resolver tries obfuscated bundled secret before scanning local binary", async () => {
	let scanned = false;
	const { fetchImpl } = sequenceFetch([new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })]);
	const resolve = createAutomaticSecretResolver({
		env: {},
		fetchImpl,
		bundled: () => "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ue",
		candidates: () => { scanned = true; return []; },
	});
	assert.equal(await resolve(), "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ue");
	assert.equal(scanned, false, "no binary scan needed when bundled secret is accepted");
});

test("toGeminiToolParameters converts JSON Schema to uppercase Gemini OpenAPI Schema and resolves $defs", () => {
	const schema = {
		type: "object",
		$defs: { Mode: { type: "string", enum: ["fast", "deep"] } },
		properties: {
			mode: { $ref: "#/$defs/Mode" },
			count: { type: ["integer", "null"], minimum: 1 },
			tag: { const: "v1" },
		},
		required: ["mode"],
		additionalProperties: false,
	};
	const converted = toGeminiToolParameters(schema) as any;
	assert.equal(converted.type, "OBJECT");
	assert.equal(converted.additionalProperties, undefined);
	assert.deepEqual(converted.properties.mode, { type: "STRING", enum: ["fast", "deep"] });
	assert.deepEqual(converted.properties.count, { type: "INTEGER", nullable: true, minimum: 1 });
	assert.deepEqual(converted.properties.tag, { type: "STRING", enum: ["v1"] });
	assert.deepEqual(converted.required, ["mode"]);
});

test("AgyConversation increments requestIndex/stepIndex, tracks model flags, and claims ACL once", () => {
	const conv = new AgyConversation({ cascadeId: "cas-1", trajectoryId: "traj-1", sessionId: "-42", writesAcl: true, nowMillis: () => 1700000000000 });
	assert.equal(conv.claimAcl(), "traj-1");
	assert.equal(conv.claimAcl(), undefined);
	const t1 = conv.nextTurn("gemini-3.8-flash-low");
	assert.equal(t1.requestId, "agent/cas-1/1700000000000/traj-1/1");
	assert.equal(t1.labelRequestId, "traj-1-0");
	assert.equal(t1.usedClaude, false);
	const t2 = conv.nextTurn("claude-sonnet-5-5-low");
	assert.equal(t2.stepIndex, 2);
	assert.equal(t2.usedClaude, true);
	assert.equal(t2.usedNonGemini, true);
});

test("Copilot interaction tracker rotates ID on new user turn and stays stable during tool loop", () => {
	const next = createInteractionTracker();
	const first = next(true);
	assert.equal(next(false), first);
	assert.equal(next(false), first);
	const second = next(true);
	assert.notEqual(second, first);
});
