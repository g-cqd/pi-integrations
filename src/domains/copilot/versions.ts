/**
 * Dynamic VS Code + Copilot Chat version keeper for the Copilot domain.
 *
 * Mirrors Ask's `VSCodeBuild` + `CopilotVersions`: reads the latest official
 * VS Code build from `update.code.visualstudio.com`, validates the download
 * archive stays on `vscode.download.prss.microsoft.com`, fetches only the ZIP
 * central directory and `product.json` + `extensions/copilot/package.json` via
 * bounded HTTP Range requests, verifies commit/version parity, and caches the
 * plain version pair hourly (5 m error backoff, 2 s timeout, build-time fallback).
 */
import { inflateRawSync } from "node:zlib";
import {
	createKeptVersion, defaultVersionCachePath, fetchBoundedBytes, isPlainVersion, VERSION_TIMEOUT_MS,
	type FetchImplementation,
} from "../../shared/index.ts";

export interface CopilotClientVersion {
	vscode: string;
	chat: string;
}

export const KNOWN_COPILOT_VERSION: CopilotClientVersion = {
	vscode: "1.149.1",
	chat: "0.77.0",
};

export const VSCODE_UPDATE_URL = "https://update.code.visualstudio.com/api/update/darwin-arm64/stable/latest";
const VSCODE_DOWNLOAD_HOST = "vscode.download.prss.microsoft.com";
const APP_PREFIX = "Visual Studio Code.app/Contents/Resources/app/";
const PRODUCT_ENTRY = `${APP_PREFIX}product.json`;
const COPILOT_ENTRY = `${APP_PREFIX}extensions/copilot/package.json`;
const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const MAX_CD_BYTES = 4 * 1024 * 1024;
const MAX_INFLATED_BYTES = 1024 * 1024;
const MAX_COMPRESSED_BYTES = 512 * 1024;

export function isPlainCopilotVersion(value: unknown): value is CopilotClientVersion {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const v = value as Record<string, unknown>;
	return isPlainVersion(v.vscode) && isPlainVersion(v.chat);
}

interface ZipEntry {
	method: number;
	compressedSize: number;
	uncompressedSize: number;
	localHeaderOffset: number;
}

/** Locate the ZIP End-of-Central-Directory record in the tail buffer. */
export function locateCentralDirectory(tail: Uint8Array): { offset: number; size: number } | undefined {
	const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
	for (let i = tail.byteLength - 22; i >= 0; i--) {
		if (view.getUint32(i, true) !== EOCD_SIG) continue;
		const commentLen = view.getUint16(i + 20, true);
		if (i + 22 + commentLen !== tail.byteLength) continue;
		const size = view.getUint32(i + 12, true);
		const offset = view.getUint32(i + 16, true);
		// Refuse ZIP64 sentinel values; VS Code's archive is ~350 MB (< 4 GiB).
		if (size === 0xffffffff || offset === 0xffffffff || size === 0 || size > MAX_CD_BYTES) return undefined;
		return { offset, size };
	}
	return undefined;
}

/** Extract named entry metadata from the ZIP Central Directory bytes. */
export function parseCentralDirectoryEntries(cd: Uint8Array, wanted: ReadonlySet<string>): Map<string, ZipEntry> {
	const view = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const found = new Map<string, ZipEntry>();
	let pos = 0;
	while (pos + 46 <= cd.byteLength && found.size < wanted.size) {
		if (view.getUint32(pos, true) !== CD_SIG) break;
		const method = view.getUint16(pos + 10, true);
		const compressedSize = view.getUint32(pos + 20, true);
		const uncompressedSize = view.getUint32(pos + 24, true);
		const nameLen = view.getUint16(pos + 28, true);
		const extraLen = view.getUint16(pos + 30, true);
		const commentLen = view.getUint16(pos + 32, true);
		const localHeaderOffset = view.getUint32(pos + 42, true);
		const next = pos + 46 + nameLen + extraLen + commentLen;
		if (next > cd.byteLength) break;
		try {
			const name = decoder.decode(cd.subarray(pos + 46, pos + 46 + nameLen));
			if (wanted.has(name)) {
				found.set(name, { method, compressedSize, uncompressedSize, localHeaderOffset });
			}
		} catch { /* ignore non-UTF-8 entry names */ }
		pos = next;
	}
	return found;
}

/** Extract and inflate one entry's payload from a Local File Header range buffer. */
export function extractEntryPayload(local: Uint8Array, entry: ZipEntry): Uint8Array | undefined {
	if (local.byteLength < 30) return undefined;
	const view = new DataView(local.buffer, local.byteOffset, local.byteLength);
	if (view.getUint32(0, true) !== LFH_SIG) return undefined;
	const nameLen = view.getUint16(26, true);
	const extraLen = view.getUint16(28, true);
	const dataStart = 30 + nameLen + extraLen;
	const dataEnd = dataStart + entry.compressedSize;
	if (dataEnd > local.byteLength || entry.compressedSize > MAX_COMPRESSED_BYTES || entry.uncompressedSize > MAX_INFLATED_BYTES) {
		return undefined;
	}
	const raw = local.subarray(dataStart, dataEnd);
	if (entry.method === 0) return raw;
	if (entry.method === 8) {
		try {
			const out = new Uint8Array(inflateRawSync(raw, { maxOutputLength: MAX_INFLATED_BYTES }));
			return out.byteLength <= MAX_INFLATED_BYTES ? out : undefined;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** Fetch the newest official VS Code + built-in Copilot Chat versions via HTTP ranges. */
export async function fetchLatestVSCodeBuild(options: {
	fetchImpl?: FetchImplementation;
	timeoutMs?: number;
	signal?: AbortSignal;
} = {}): Promise<CopilotClientVersion | undefined> {
	const timeoutMs = options.timeoutMs ?? VERSION_TIMEOUT_MS;
	const deadline = AbortSignal.timeout(timeoutMs);
	const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
	const getBytes = (url: string, range?: string, limit = 65_536) =>
		fetchBoundedBytes(url, {
			fetchImpl: options.fetchImpl,
			headers: range
				? { Accept: "application/octet-stream", "Accept-Encoding": "gzip", Range: range }
				: { Accept: "application/json", "Accept-Encoding": "gzip" },
			limit,
			timeoutMs,
			signal,
			expectedStatus: range ? 206 : 200,
		});

	const releaseBytes = await getBytes(VSCODE_UPDATE_URL, undefined, 65_536);
	if (!releaseBytes) return undefined;
	let release: Record<string, unknown>;
	try {
		const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(releaseBytes));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		release = parsed as Record<string, unknown>;
	} catch {
		return undefined;
	}
	const commit = release.version;
	const productVersion = release.productVersion;
	const archiveRaw = release.url;
	if (typeof commit !== "string" || !commit || typeof productVersion !== "string" || typeof archiveRaw !== "string") {
		return undefined;
	}
	let archiveUrl: URL;
	try { archiveUrl = new URL(archiveRaw); } catch { return undefined; }
	if (archiveUrl.protocol !== "https:" || archiveUrl.hostname !== VSCODE_DOWNLOAD_HOST ||
		archiveUrl.username || archiveUrl.password || !archiveUrl.pathname.includes(`/${commit}/`)) {
		return undefined;
	}
	const archive = archiveUrl.toString();
	const tail = await getBytes(archive, "bytes=-65536", 65_536);
	if (!tail) return undefined;
	const cdInfo = locateCentralDirectory(tail);
	if (!cdInfo) return undefined;
	const cdBytes = await getBytes(archive, `bytes=${cdInfo.offset}-${cdInfo.offset + cdInfo.size - 1}`, cdInfo.size);
	if (!cdBytes) return undefined;
	const entries = parseCentralDirectoryEntries(cdBytes, new Set([PRODUCT_ENTRY, COPILOT_ENTRY]));
	const readJson = async (name: string): Promise<Record<string, unknown> | undefined> => {
		const entry = entries.get(name);
		if (!entry || entry.compressedSize > MAX_COMPRESSED_BYTES) return undefined;
		// Local file header (30) + filename + up to 256 bytes extra + compressed payload.
		const span = 30 + name.length + 256 + entry.compressedSize;
		const local = await getBytes(archive, `bytes=${entry.localHeaderOffset}-${entry.localHeaderOffset + span - 1}`, span);
		if (!local) return undefined;
		const payload = extractEntryPayload(local, entry);
		if (!payload) return undefined;
		try {
			const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
			return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
		} catch {
			return undefined;
		}
	};
	const [product, chat] = await Promise.all([readJson(PRODUCT_ENTRY), readJson(COPILOT_ENTRY)]);
	if (!product || !chat) return undefined;
	if (product.commit !== commit || product.version !== productVersion || chat.name !== "copilot-chat") return undefined;
	const candidate = { vscode: product.version, chat: chat.version };
	return isPlainCopilotVersion(candidate) ? candidate : undefined;
}

export type CopilotVersionResolver = (signal?: AbortSignal) => Promise<CopilotClientVersion>;

export function createCopilotVersions(options: {
	cachePath?: string;
	fetchImpl?: FetchImplementation;
	timeoutMs?: number;
	now?: () => number;
	env?: Record<string, string | undefined>;
} = {}): CopilotVersionResolver {
	return createKeptVersion<CopilotClientVersion>({
		cachePath: options.cachePath ?? defaultVersionCachePath("copilot-vscode-version.json", options.env),
		isUsable: isPlainCopilotVersion,
		fallback: KNOWN_COPILOT_VERSION,
		now: options.now,
		read: (signal) => fetchLatestVSCodeBuild({
			fetchImpl: options.fetchImpl,
			timeoutMs: options.timeoutMs,
			signal,
		}),
	});
}
