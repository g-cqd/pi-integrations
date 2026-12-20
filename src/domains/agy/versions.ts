/**
 * Dynamic `agy` CLI version keeper, mirroring Ask's `AgyVersions`.
 *
 * Reads `Stable Version: <version>` from Antigravity's auto-updater status page
 * at most once an hour (5 m error backoff, 2 s timeout, build-time fallback).
 */
import {
	createRemoteVersion, defaultVersionCachePath, isPlainVersion, type FetchImplementation,
} from "../../shared/index.ts";

export const KNOWN_AGY_VERSION = "1.6.1";
export const KNOWN_AGY_CHANGELIST = 1_048_171_266;
export const AGY_UPDATE_URL = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app";
export const GO_CLIENT_USER_AGENT = "Go-http-client/2.0";

export function parseAgyStableVersion(body: Uint8Array): string | undefined {
	const text = new TextDecoder("utf-8").decode(body);
	const marker = "Stable Version: ";
	const idx = text.indexOf(marker);
	if (idx < 0) return undefined;
	const rest = text.slice(idx + marker.length);
	const match = /^([0-9.]+)/.exec(rest);
	if (!match) return undefined;
	const version = match[1]!.replace(/\.+$/, "");
	return isPlainVersion(version) ? version : undefined;
}

export type AgyVersionResolver = (signal?: AbortSignal) => Promise<string>;

export function createAgyVersions(options: {
	cachePath?: string;
	fetchImpl?: FetchImplementation;
	timeoutMs?: number;
	now?: () => number;
	env?: Record<string, string | undefined>;
} = {}): AgyVersionResolver {
	return createRemoteVersion({
		service: AGY_UPDATE_URL,
		fallback: KNOWN_AGY_VERSION,
		extract: parseAgyStableVersion,
		cachePath: options.cachePath ?? defaultVersionCachePath("agy-cli-version.json", options.env),
		limit: 4096,
		timeoutMs: options.timeoutMs,
		headers: {
			Accept: "text/html",
			"Accept-Encoding": "gzip",
			"User-Agent": GO_CLIENT_USER_AGENT,
		},
		fetchImpl: options.fetchImpl,
		now: options.now,
	});
}
