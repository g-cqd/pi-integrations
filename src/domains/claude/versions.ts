/**
 * Dynamic Claude Code CLI version keeper, mirroring Ask's `ClaudeVersions`.
 *
 * Reads the latest Claude Code version from the public GCS release feed at
 * most once an hour (5 m error backoff, 2 s timeout, build-time fallback).
 */
import {
	createRemoteVersion, defaultVersionCachePath, isPlainVersion, type FetchImplementation,
} from "../../shared/index.ts";

export const KNOWN_CLAUDE_VERSION = "2.1.339";
export const CLAUDE_RELEASE_URL =
	"https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases/latest";
export const CLAUDE_TOKEN_USER_AGENT = "axios/1.15.2";

export function claudeUserAgent(version: string = KNOWN_CLAUDE_VERSION): string {
	const safe = isPlainVersion(version) ? version : KNOWN_CLAUDE_VERSION;
	return `claude-cli/${safe} (external, cli)`;
}

export function parseClaudeReleaseVersion(body: Uint8Array): string | undefined {
	const trimmed = new TextDecoder("utf-8").decode(body).trim();
	return isPlainVersion(trimmed) ? trimmed : undefined;
}

export type ClaudeVersionResolver = (signal?: AbortSignal) => Promise<string>;

export function createClaudeVersions(options: {
	cachePath?: string;
	fetchImpl?: FetchImplementation;
	timeoutMs?: number;
	now?: () => number;
	env?: Record<string, string | undefined>;
} = {}): ClaudeVersionResolver {
	return createRemoteVersion({
		service: CLAUDE_RELEASE_URL,
		fallback: KNOWN_CLAUDE_VERSION,
		extract: parseClaudeReleaseVersion,
		cachePath: options.cachePath ?? defaultVersionCachePath("claude-cli-version.json", options.env),
		limit: 128,
		timeoutMs: options.timeoutMs,
		fetchImpl: options.fetchImpl,
		now: options.now,
	});
}
