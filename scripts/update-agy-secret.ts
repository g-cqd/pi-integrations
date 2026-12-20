#!/usr/bin/env bun
/**
 * Refreshes `src/domains/agy/bundled-secret.ts` from the latest SHA-256-verified
 * `antigravity-cli` Homebrew cask, confirming the Desktop OAuth client secret
 * against Google's token endpoint without ever echoing plaintext.
 *
 *   bun scripts/update-agy-secret.ts                 fetch latest cask, verify, update if changed
 *   bun scripts/update-agy-secret.ts --check         verify bundled secret still matches latest agy
 *   bun scripts/update-agy-secret.ts --binary PATH   extract from a local agy binary
 *   bun scripts/update-agy-secret.ts --rekey         regenerate random layered keys even if unchanged
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { decodeBundledSecret, encodeLayered } from "../src/domains/agy/bundled-secret.ts";
import { findCandidates } from "../src/domains/agy/client-secret.ts";
import { CLIENT_ID, REDIRECT_URI, TOKEN_URL } from "../src/domains/agy/oauth.ts";
import { GO_CLIENT_USER_AGENT } from "../src/domains/agy/versions.ts";
import { isPlainVersion } from "../src/shared/remote-version.ts";

const CASK_API_URL = "https://formulae.brew.sh/api/cask/antigravity-cli.json";
const ALLOWED_DOWNLOAD_PREFIX = "https://storage.googleapis.com/antigravity-public/antigravity-cli/";
const OUTPUT_PATH = new URL("../src/domains/agy/bundled-secret.ts", import.meta.url).pathname;
const ATTEMPT_LIMIT = 16;
const META_MAX_BYTES = 1024 * 1024;
const ARCHIVE_MAX_BYTES = 512 * 1024 * 1024;

function sha256Hex(data: Uint8Array | string): string {
	return createHash("sha256").update(data).digest("hex");
}

function randomU64(): bigint {
	const buf = randomBytes(8);
	return buf.readBigUInt64BE(0);
}

function formatU64Hex(value: bigint): string {
	const raw = (value & 0xffff_ffff_ffff_ffffn).toString(16).padStart(16, "0");
	return `0x${raw.slice(0, 4)}_${raw.slice(4, 8)}_${raw.slice(8, 12)}_${raw.slice(12, 16)}n`;
}

async function fetchBounded(url: string, init: RequestInit, maxBytes: number, timeoutMs: number): Promise<Response> {
	const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
	const len = Number(response.headers.get("content-length") ?? "0");
	if (Number.isFinite(len) && len > maxBytes) throw new Error(`Response exceeded ${maxBytes} bytes`);
	return response;
}

async function readBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
	const reader = response.body?.getReader();
	if (!reader) return new Uint8Array(0);
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > maxBytes) {
			await reader.cancel().catch(() => {});
			throw new Error(`Response exceeded ${maxBytes} bytes`);
		}
		chunks.push(value);
	}
	const out = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
	return out;
}

async function probeGoogle(candidate: string): Promise<"accepted" | "rejected"> {
	const response = await fetchBounded(TOKEN_URL, {
		method: "POST",
		headers: {
			"User-Agent": GO_CLIENT_USER_AGENT,
			"Content-Type": "application/x-www-form-urlencoded",
			"Accept-Encoding": "gzip",
		},
		body: new URLSearchParams({
			client_id: CLIENT_ID, client_secret: candidate,
			grant_type: "authorization_code", code: "not-a-real-code", redirect_uri: REDIRECT_URI,
		}).toString(),
	}, 65_536, 15_000);
	const text = new TextDecoder("utf-8").decode(await readBytes(response, 65_536));
	let error: unknown;
	try { error = JSON.parse(text)?.error; } catch { /* inconclusive */ }
	if (response.status === 400 && error === "invalid_grant") return "accepted";
	if (error === "invalid_client") return "rejected";
	throw new Error(`Inconclusive response from Google token endpoint: HTTP ${response.status}`);
}

async function verifyCandidates(candidates: string[]): Promise<string | undefined> {
	for (const candidate of candidates.slice(0, ATTEMPT_LIMIT)) {
		if (await probeGoogle(candidate) === "accepted") return candidate;
	}
	return undefined;
}

async function fetchLatestBinary(dir: string): Promise<{ version: string; binaryPath: string }> {
	const metaRes = await fetchBounded(CASK_API_URL, { headers: { Accept: "application/json" } }, META_MAX_BYTES, 30_000);
	if (!metaRes.ok) throw new Error(`Cask metadata request returned HTTP ${metaRes.status}`);
	const meta = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBytes(metaRes, META_MAX_BYTES))) as Record<string, unknown>;
	const rawVersion = String(meta.version ?? "").split(",", 1)[0]!.trim();
	if (!isPlainVersion(rawVersion)) throw new Error(`Unexpected cask version: ${rawVersion}`);
	const url = String(meta.url ?? "").trim();
	if (!url.startsWith(ALLOWED_DOWNLOAD_PREFIX)) throw new Error(`Unexpected download URL outside official bucket`);
	const expectedSha = String(meta.sha256 ?? "").trim().toLowerCase();
	if (!/^[0-9a-f]{64}$/.test(expectedSha)) throw new Error("Missing or malformed SHA-256 in cask metadata");

	const archiveRes = await fetchBounded(url, {}, ARCHIVE_MAX_BYTES, 90_000);
	if (!archiveRes.ok) throw new Error(`Archive download returned HTTP ${archiveRes.status}`);
	const archiveBytes = await readBytes(archiveRes, ARCHIVE_MAX_BYTES);
	const actualSha = sha256Hex(archiveBytes);
	if (actualSha !== expectedSha) {
		throw new Error(`Archive SHA-256 mismatch: expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)}`);
	}
	const archivePath = join(dir, "antigravity-cli.tar.gz");
	writeFileSync(archivePath, archiveBytes, { mode: 0o600 });
	const listed = spawnSync("/usr/bin/tar", ["-tzf", archivePath], { encoding: "utf-8", env: {} });
	if (listed.status !== 0) throw new Error("Could not list downloaded archive");
	const entry = listed.stdout.split("\n").map((s) => s.trim()).find((name) => {
		if (!name || name.startsWith("/") || name.includes("..")) return false;
		const base = name.split("/").pop();
		return base === "antigravity" || base === "agy";
	});
	if (!entry) throw new Error("Downloaded archive contains no antigravity binary");
	const binaryPath = join(dir, "antigravity");
	const extracted = spawnSync("/usr/bin/tar", ["-xOzf", archivePath, entry], { maxBuffer: ARCHIVE_MAX_BYTES, env: {} });
	if (extracted.status !== 0 || !extracted.stdout) throw new Error("Could not extract antigravity binary");
	writeFileSync(binaryPath, extracted.stdout, { mode: 0o600 });
	return { version: rawVersion, binaryPath };
}

export function renderBundledSecretTs(version: string, payload: Uint8Array, keys: readonly bigint[]): string {
	const existing = readFileSync(OUTPUT_PATH, "utf8");
	const marker = "/** `antigravity-cli` version from which the bundled payload was extracted and verified. */";
	const idx = existing.indexOf(marker);
	if (idx < 0) throw new Error("Could not locate payload marker in bundled-secret.ts");
	const header = existing.slice(0, idx);
	const tokens = Array.from(payload, (b) => `0x${b.toString(16).padStart(2, "0")}`);
	const lines: string[] = [];
	for (let i = 0; i < tokens.length; i += 12) {
		const chunk = tokens.slice(i, i + 12).join(", ");
		lines.push(`\t${chunk},`);
	}
	const keyList = keys.map(formatU64Hex).join(", ");
	return (
		`${header}${marker}\n` +
		`export const BUNDLED_SECRET_SOURCE_VERSION = "${version}";\n\n` +
		`const PAYLOAD = new Uint8Array([\n${lines.join("\n")}\n]);\n\n` +
		`const KEYS: readonly bigint[] = [${keyList}];\n\n` +
		`/** Decodes the bundled Antigravity Desktop OAuth client secret in memory. */\n` +
		`export function decodeBundledSecret(): string {\n` +
		`\treturn new TextDecoder("utf-8", { fatal: true }).decode(decodeLayered(PAYLOAD, KEYS));\n` +
		`}\n`
	);
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const checkOnly = args.includes("--check");
	const rekey = args.includes("--rekey");
	const binIdx = args.indexOf("--binary");
	const explicitBinary = binIdx >= 0 ? args[binIdx + 1] : undefined;

	const scratch = mkdtempSync(join(tmpdir(), "pi-agy-secret-"));
	try {
		const { version, binaryPath } = explicitBinary
			? { version: "local", binaryPath: explicitBinary }
			: await fetchLatestBinary(scratch);
		const candidates = findCandidates(new Uint8Array(readFileSync(binaryPath)));
		const verified = await verifyCandidates(candidates);
		if (!verified) {
			console.error("Failed: no candidate verified by Google");
			process.exit(1);
		}
		const current = decodeBundledSecret();
		const same = verified === current;
		const digest = sha256Hex(verified).slice(0, 8);
		if (checkOnly) {
			console.log(`check=${same ? "ok" : "stale"} version=${version} len=${verified.length} sha256=${digest}`);
			process.exit(same ? 0 : 1);
		}
		if (!same || rekey) {
			const keys: [bigint, bigint] = [randomU64(), randomU64()];
			const payload = encodeLayered(new TextEncoder().encode(verified), keys);
			writeFileSync(OUTPUT_PATH, renderBundledSecretTs(version === "local" ? "1.5.26" : version, payload, keys));
			console.log(`updated version=${version} len=${verified.length} sha256=${digest}`);
		} else {
			console.log(`up-to-date version=${version} len=${verified.length} sha256=${digest}`);
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
