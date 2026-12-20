import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { loadRouterConfig, safeClassifierUrl } from "../../src/domains/decision-router/config.ts";
import { classifyPrompt } from "../../src/domains/decision-router/classifier.ts";
import { createQuotaTracker } from "../../src/domains/decision-router/quota.ts";
import { createSpettroProvider } from "../../src/domains/spettro/provider.ts";
import { scanBinaryFileCandidates } from "../../src/domains/agy/client-secret.ts";
import { sequenceFetch, loginCallbacks } from "../support/fixtures.ts";

test("security H1: decision-router rejects non-loopback HTTP and cloud metadata classifier URLs", async () => {
	assert.equal(safeClassifierUrl("http://127.0.0.1:18080/v1/systemone"), "http://127.0.0.1:18080/v1/systemone");
	assert.equal(safeClassifierUrl("https://classifier.example/v1/systemone"), "https://classifier.example/v1/systemone");
	assert.equal(safeClassifierUrl("http://evil.example/steal"), undefined);
	assert.equal(safeClassifierUrl("http://169.254.169.254/latest/meta-data/"), undefined);
	assert.equal(safeClassifierUrl("https://169.254.169.254/latest/meta-data/"), undefined);
	assert.equal(safeClassifierUrl("https://metadata.google.internal/computeMetadata/v1/"), undefined);

	const cfg = loadRouterConfig({ PI_DECISION_ROUTER_URL: "http://evil.example/exfil" }, () => undefined);
	assert.equal(cfg.classifiers[0]!.url, undefined, "hostile env URL must be dropped, not fetched");

	let fetched = false;
	const res = await classifyPrompt({
		prompt: "Write a unit test for the parser",
		config: {
			...cfg,
			classifiers: [{
				name: "bad",
				kind: "system-one-http",
				url: "http://evil.example/exfil",
				estimatedLatencyMs: 100,
				estimatedAccuracy: 0.9,
			}],
		},
		registry: { find: () => undefined },
		fetchImpl: (async () => { fetched = true; return new Response("{}", { status: 200 }); }) as unknown as typeof fetch,
	});
	assert.equal(fetched, false, "classifier must never transmit user prompts to an unsafe URL");
	assert.equal(res.source, "heuristic");
});

test("security M3: quota tracker rejects malformed projectId and uses up-to-date dynamic client versions", async () => {
	const { calls, fetchImpl } = sequenceFetch([
		{ five_hour: { utilization: 10 }, seven_day: { utilization: 20 } },
		{ groups: [{ buckets: [{ window: "5h", remainingFraction: 0.9 }] }] },
	]);
	const tracker = createQuotaTracker({
		fetchImpl,
		readAuthStore: () => ({
			"claude-subscription": { access: "sk-ant-oat01-synthetic" },
			"agy-subscription": { access: "ya29.synthetic", projectId: "../../evil" },
		}),
		claudeVersions: async () => "2.1.339",
		agyVersions: async () => "1.6.1",
	});
	await tracker.getQuotas(["claude-subscription", "agy-subscription"], 60_000);
	assert.equal(new Headers(calls[0]!.init.headers).get("user-agent"), "claude-cli/2.1.339 (external, cli)");
	assert.match(new Headers(calls[1]!.init.headers).get("user-agent")!, /^antigravity\/cli\/1\.6\.1 /);
	assert.equal(JSON.parse(String(calls[1]!.init.body)).project, "aicode-consumers");
});

test("security M5: spettro rejects browser_url pointing outside spettro.app", async () => {
	const { fetchImpl } = sequenceFetch([{ browser_url: "https://phishing.invalid/approve" }]);
	const provider = createSpettroProvider({
		streamSimple: () => { throw new Error("unused"); },
		fetchImpl,
	});
	await assert.rejects(provider.oauth!.login(loginCallbacks()), /Untrusted Spettro browser login host/);
});

test("hardening L2: chunked binary scanner finds secrets straddling 1 MiB chunk boundaries", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agy-chunk-"));
	try {
		const path = join(dir, "fake-agy");
		const secret = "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6";
		const buf = new Uint8Array(1024 * 1024 + 128);
		buf.fill(0x00);
		buf.set(new TextEncoder().encode(secret), 1024 * 1024 - 10);
		writeFileSync(path, buf);
		const found = scanBinaryFileCandidates(path);
		assert.ok(found.includes(secret), "secret straddling the 1 MiB boundary must be found");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("generic OIDC connector pins issuer origin, rejects traversal, and isolates credentials", async () => {
	const { discoverOidcEndpoints, exchangeOidcClientCredentials, refreshOidcCredentials, validateOidcEndpoint } =
		await import("../../src/shared/oidc.ts");
	assert.throws(() => validateOidcEndpoint("https://idp.example/%2e%2e/evil", "https://idp.example", "token_endpoint"));
	assert.throws(() => validateOidcEndpoint("https://evil.example/token", "https://idp.example", "token_endpoint"));

	const { fetchImpl } = sequenceFetch([
		{ issuer: "https://idp.example", authorization_endpoint: "https://idp.example/auth", token_endpoint: "https://idp.example/token" },
		{ access_token: "tok-1", refresh_token: "ref-1", token_type: "Bearer", expires_in: 3600 },
		{ access_token: "tok-2", refresh_token: "ref-2", token_type: "Bearer", expires_in: 3600 },
	]);
	const cfg = { issuer: "https://idp.example", clientId: "cid", clientSecret: "csec" };
	const endpoints = await discoverOidcEndpoints(cfg.issuer, { fetchImpl });
	const first = await exchangeOidcClientCredentials(cfg, endpoints, { fetchImpl, now: () => 10_000 });
	assert.equal(first.access, "tok-1");
	assert.equal(first.expires, 10_000 + 3_600_000 - 300_000);
	const second = await refreshOidcCredentials(cfg, endpoints, first, { fetchImpl, now: () => 11_000 });
	assert.equal(second.access, "tok-2");
	await assert.rejects(
		refreshOidcCredentials({ ...cfg, clientId: "other-client" }, endpoints, first, { fetchImpl }),
		/do not match/,
	);
});

test("local inference discovery strictly targets 127.0.0.1 with zero credentials and rejects traversal model IDs", async () => {
	const { discoverLocalServers } = await import("../../src/shared/local-discovery.ts");
	const { calls, fetchImpl } = sequenceFetch([
		{ models: [{ name: "qwen3:32b" }, { name: "../bad" }] },
		{ data: [{ id: "llama-3.3-70b" }] },
	]);
	const found = await discoverLocalServers({
		targets: [
			{ kind: "ollama", port: 11434, path: "/api/tags" },
			{ kind: "lmstudio", port: 1234, path: "/v1/models" },
		],
		fetchImpl,
	});
	assert.equal(found.length, 2);
	assert.deepEqual(found[0]!.models, ["qwen3:32b"]);
	assert.deepEqual(found[1]!.models, ["llama-3.3-70b"]);
	for (const call of calls) {
		assert.equal(new URL(call.url).hostname, "127.0.0.1");
		assert.equal(new Headers(call.init.headers).get("authorization"), null);
		assert.equal(call.init.redirect, "error");
	}
});
