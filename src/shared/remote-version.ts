/**
 * Hourly cached remote version keeper for first-party CLI wire parity.
 *
 * Mirrors Ask's `RemoteVersion` / `KeptVersion`: reads a plain release version
 * from a public feed under a strict byte cap and 2-second timeout, refuses
 * redirects, validates the version against a strict numeric pattern so nothing
 * can smuggle header bytes, and caches the result locally (1 h TTL, 5 m error
 * backoff, build-time fallback). Never throws and never runs during extension
 * registration.
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { FetchImplementation } from "./http.ts";

export const VERSION_FRESH_MS = 60 * 60 * 1000;
export const VERSION_RETRY_MS = 5 * 60 * 1000;
export const VERSION_TIMEOUT_MS = 2000;
const CACHE_MAX_BYTES = 4096;

/** Two to four dot-separated numbers of at most six digits each (no whitespace or header chars). */
const PLAIN_VERSION_RE = /^\d{1,6}(?:\.\d{1,6}){1,3}$/;

export function isPlainVersion(value: unknown): value is string {
	return typeof value === "string" && PLAIN_VERSION_RE.test(value);
}

/** Default cache file location under `~/.cache/pi-integrations/versions/<filename>`. */
export function defaultVersionCachePath(
	filename: string,
	env: Record<string, string | undefined> = process.env,
): string {
	const root = env.PI_INTEGRATIONS_CACHE_DIR?.trim() || join(homedir(), ".cache", "pi-integrations");
	return join(root, "versions", filename);
}

interface StoredVersion<T> {
	version: T;
	at: number;
}

export interface KeptVersionOptions<T> {
	/** Optional JSON file path; when omitted, caches in memory only (for hermetic tests). */
	cachePath?: string;
	isUsable: (value: unknown) => value is T;
	fallback: T;
	read: (signal?: AbortSignal) => Promise<T | undefined>;
	now?: () => number;
	freshForMs?: number;
	retryAfterMs?: number;
}

function readCacheFile<T>(path: string, isUsable: (value: unknown) => value is T): StoredVersion<T> | undefined {
	try {
		const info = statSync(path);
		if (!info.isFile() || info.size > CACHE_MAX_BYTES) return undefined;
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const record = parsed as Record<string, unknown>;
		if (typeof record.at !== "number" || !Number.isFinite(record.at) || !isUsable(record.version)) return undefined;
		return { version: record.version, at: record.at };
	} catch {
		return undefined;
	}
}

function writeCacheFile<T>(path: string, stored: StoredVersion<T>): void {
	try {
		const dir = dirname(path);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tmp = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
		writeFileSync(tmp, JSON.stringify(stored), { mode: 0o600 });
		renameSync(tmp, path);
	} catch {
		// Cache persistence is best-effort; never interrupt a provider request.
	}
}

/**
 * Create a cached version resolver. Coalesces concurrent refreshes, serves fresh
 * cached values without network, and backs off for 5 minutes after any failure.
 */
export function createKeptVersion<T>(options: KeptVersionOptions<T>): (signal?: AbortSignal) => Promise<T> {
	const now = options.now ?? Date.now;
	const freshFor = options.freshForMs ?? VERSION_FRESH_MS;
	const retryAfter = options.retryAfterMs ?? VERSION_RETRY_MS;
	let memory: StoredVersion<T> | undefined;
	let inFlight: Promise<T> | undefined;

	const load = (): StoredVersion<T> | undefined => {
		if (memory) return memory;
		if (!options.cachePath) return undefined;
		memory = readCacheFile(options.cachePath, options.isUsable);
		return memory;
	};

	const save = (stored: StoredVersion<T>) => {
		memory = stored;
		if (options.cachePath) writeCacheFile(options.cachePath, stored);
	};

	return async (signal?: AbortSignal): Promise<T> => {
		const ts = now();
		const kept = load();
		if (kept && ts >= kept.at && ts - kept.at < freshFor) return kept.version;
		if (signal?.aborted) return kept?.version ?? options.fallback;
		if (!inFlight) {
			inFlight = (async () => {
				try {
					const value = await options.read(signal);
					if (value !== undefined && options.isUsable(value)) {
						save({ version: value, at: now() });
						return value;
					}
				} catch {
					// Fall through to stale/fallback with error backoff.
				}
				const stale = kept?.version ?? options.fallback;
				save({ version: stale, at: now() - freshFor + retryAfter });
				return stale;
			})().finally(() => {
				inFlight = undefined;
			});
		}
		return inFlight;
	};
}

/** Bounded, redirect-refusing GET returning raw bytes or undefined on any error/timeout/oversize. */
export async function fetchBoundedBytes(
	url: string,
	options: {
		fetchImpl?: FetchImplementation;
		headers?: Record<string, string>;
		limit: number;
		timeoutMs?: number;
		signal?: AbortSignal;
		expectedStatus?: number;
	},
): Promise<Uint8Array | undefined> {
	const timeout = AbortSignal.timeout(options.timeoutMs ?? VERSION_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	try {
		const response = await (options.fetchImpl ?? fetch)(url, {
			method: "GET",
			headers: options.headers,
			redirect: "error",
			signal,
		});
		if (response.status !== (options.expectedStatus ?? 200)) {
			void response.body?.cancel().catch(() => {});
			return undefined;
		}
		const reader = response.body?.getReader();
		if (!reader) return new Uint8Array(0);
		const chunks: Uint8Array[] = [];
		let size = 0;
		let onAbort: (() => void) | undefined;
		try {
			while (true) {
				const abortRace = new Promise<never>((_, reject) => {
					const listener = () => reject(signal.reason ?? new Error("aborted"));
					onAbort = listener;
					if (signal.aborted) listener();
					else signal.addEventListener("abort", listener, { once: true });
				});
				const step = await Promise.race([reader.read(), abortRace]);
				if (onAbort) signal.removeEventListener("abort", onAbort);
				if (step.done) break;
				size += step.value.byteLength;
				if (size > options.limit) {
					void reader.cancel().catch(() => {});
					return undefined;
				}
				chunks.push(step.value);
			}
		} finally {
			if (onAbort) signal.removeEventListener("abort", onAbort);
			reader.releaseLock();
		}
		const out = new Uint8Array(size);
		let offset = 0;
		for (const chunk of chunks) {
			out.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return out;
	} catch {
		return undefined;
	}
}

export interface RemoteVersionOptions {
	service: string;
	fallback: string;
	extract: (body: Uint8Array) => string | undefined;
	cachePath?: string;
	limit?: number;
	timeoutMs?: number;
	headers?: Record<string, string>;
	fetchImpl?: FetchImplementation;
	now?: () => number;
}

/** Create a plain-version resolver backed by a single public HTTP feed. */
export function createRemoteVersion(options: RemoteVersionOptions): (signal?: AbortSignal) => Promise<string> {
	return createKeptVersion<string>({
		cachePath: options.cachePath,
		isUsable: isPlainVersion,
		fallback: options.fallback,
		now: options.now,
		read: async (signal) => {
			const bytes = await fetchBoundedBytes(options.service, {
				fetchImpl: options.fetchImpl,
				headers: options.headers ?? { "Accept-Encoding": "gzip" },
				limit: options.limit ?? 65_536,
				timeoutMs: options.timeoutMs ?? VERSION_TIMEOUT_MS,
				signal,
			});
			if (!bytes) return undefined;
			const parsed = options.extract(bytes);
			return isPlainVersion(parsed) ? parsed : undefined;
		},
	});
}
