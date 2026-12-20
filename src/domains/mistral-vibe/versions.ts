/**
 * Dynamic Mistral Vibe CLI version keeper, mirroring Ask's `VibeVersions`.
 *
 * Reads `versions.stable` from Homebrew's `mistral-vibe` formula JSON at most
 * once an hour (5 m error backoff, 2 s timeout, build-time fallback).
 */
import {
	createRemoteVersion, defaultVersionCachePath, isPlainVersion, type FetchImplementation,
} from "../../shared/index.ts";

export const KNOWN_VIBE_VERSION = "3.2.1";
export const VIBE_FORMULA_URL = "https://formulae.brew.sh/api/formula/mistral-vibe.json";

/** User-Agent sent by Vibe CLI to `api.mistral.ai` (`vibe/utils/http.py:get_user_agent("mistral")`). */
export function vibeUserAgent(version: string = KNOWN_VIBE_VERSION): string {
	const safe = isPlainVersion(version) ? version : KNOWN_VIBE_VERSION;
	return `mistral-client-python/Mistral-Vibe/${safe}`;
}

export function parseVibeFormulaVersion(body: Uint8Array): string | undefined {
	try {
		const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const versions = (parsed as Record<string, unknown>).versions;
		if (!versions || typeof versions !== "object" || Array.isArray(versions)) return undefined;
		const stable = (versions as Record<string, unknown>).stable;
		return isPlainVersion(stable) ? stable : undefined;
	} catch {
		return undefined;
	}
}

export type VibeVersionResolver = (signal?: AbortSignal) => Promise<string>;

export function createVibeVersions(options: {
	cachePath?: string;
	fetchImpl?: FetchImplementation;
	timeoutMs?: number;
	now?: () => number;
	env?: Record<string, string | undefined>;
} = {}): VibeVersionResolver {
	return createRemoteVersion({
		service: VIBE_FORMULA_URL,
		fallback: KNOWN_VIBE_VERSION,
		extract: parseVibeFormulaVersion,
		cachePath: options.cachePath ?? defaultVersionCachePath("vibe-cli-version.json", options.env),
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
