/**
 * Dynamic Codex CLI version keeper, mirroring Ask's `CodexVersions`.
 *
 * Reads the latest `@openai/codex` version from npmjs at most once an hour
 * (5 m error backoff, 2 s timeout, build-time fallback).
 */
import {
	createRemoteVersion, defaultVersionCachePath, isPlainVersion, type FetchImplementation,
} from "../../shared/index.ts";

export const KNOWN_CODEX_VERSION = "0.174.0";
export const CODEX_NPM_URL = "https://registry.npmjs.org/@openai/codex/latest";
export const CODEX_ORIGINATOR = "codex_cli_rs";

export function codexUserAgent(
	version: string = KNOWN_CODEX_VERSION,
	platform: string = process.platform,
	arch: string = process.arch,
): string {
	const safe = isPlainVersion(version) ? version : KNOWN_CODEX_VERSION;
	const osName = platform === "darwin" ? "Mac OS" : platform === "win32" ? "Windows" : "Linux";
	const archName = arch === "arm64" ? "arm64" : "amd64";
	return `${CODEX_ORIGINATOR}/${safe} (${osName}; ${archName})`;
}

export function parseCodexNpmVersion(body: Uint8Array): string | undefined {
	try {
		const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const version = (parsed as Record<string, unknown>).version;
		return isPlainVersion(version) ? version : undefined;
	} catch {
		return undefined;
	}
}

export type CodexVersionResolver = (signal?: AbortSignal) => Promise<string>;

export function createCodexVersions(options: {
	cachePath?: string;
	fetchImpl?: FetchImplementation;
	timeoutMs?: number;
	now?: () => number;
	env?: Record<string, string | undefined>;
} = {}): CodexVersionResolver {
	return createRemoteVersion({
		service: CODEX_NPM_URL,
		fallback: KNOWN_CODEX_VERSION,
		extract: parseCodexNpmVersion,
		cachePath: options.cachePath ?? defaultVersionCachePath("codex-cli-version.json", options.env),
		limit: 65_536,
		timeoutMs: options.timeoutMs,
		headers: {
			Accept: "application/json",
			"Accept-Encoding": "gzip",
		},
		fetchImpl: options.fetchImpl,
		now: options.now,
	});
}
