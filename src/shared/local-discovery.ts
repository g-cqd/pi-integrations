/**
 * Opt-in loopback-only (`127.0.0.1` literal only) local inference server
 * discovery for Ollama, LM Studio, llama.cpp, vLLM, and MLX-LM.
 *
 * Security invariants:
 *   - Strictly probes `http://127.0.0.1:<port>` (never DNS names, never remote
 *     hosts, `redirect: "error"`).
 *   - Sends zero credentials (never attaches `Authorization` or any API key).
 *   - Bounded response size (256 KiB) and 500 ms per-probe timeout.
 */
import { fetchBoundedBytes } from "./remote-version.ts";
import type { FetchImplementation } from "./http.ts";

export interface LocalProbeTarget {
	kind: string;
	port: number;
	path: string;
	apiBasePath?: string;
}

export interface DiscoveredLocalServer {
	kind: string;
	baseUrl: string;
	models: string[];
}

export const DEFAULT_LOCAL_TARGETS: readonly LocalProbeTarget[] = [
	{ kind: "ollama", port: 11434, path: "/api/tags", apiBasePath: "/v1" },
	{ kind: "lmstudio", port: 1234, path: "/v1/models", apiBasePath: "/v1" },
	{ kind: "llamacpp", port: 8080, path: "/v1/models", apiBasePath: "/v1" },
	{ kind: "vllm", port: 8000, path: "/v1/models", apiBasePath: "/v1" },
	{ kind: "mlx", port: 8081, path: "/v1/models", apiBasePath: "/v1" },
];

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

function extractModelIds(parsed: unknown): string[] {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
	const obj = parsed as Record<string, unknown>;
	const rawList = Array.isArray(obj.models) ? obj.models : Array.isArray(obj.data) ? obj.data : [];
	const out: string[] = [];
	for (const entry of rawList) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const rec = entry as Record<string, unknown>;
		const candidate = typeof rec.id === "string" ? rec.id : typeof rec.name === "string" ? rec.name : undefined;
		if (candidate && MODEL_ID_RE.test(candidate) && !out.includes(candidate)) out.push(candidate);
	}
	return out;
}

export async function discoverLocalServers(options: {
	targets?: readonly LocalProbeTarget[];
	fetchImpl?: FetchImplementation;
	timeoutMs?: number;
	signal?: AbortSignal;
} = {}): Promise<DiscoveredLocalServer[]> {
	const targets = options.targets ?? DEFAULT_LOCAL_TARGETS;
	const found: DiscoveredLocalServer[] = [];
	for (const target of targets) {
		if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) continue;
		if (!target.path.startsWith("/") || target.path.includes("..")) continue;
		const probeUrl = `http://127.0.0.1:${target.port}${target.path}`;
		const bytes = await fetchBoundedBytes(probeUrl, {
			fetchImpl: options.fetchImpl,
			headers: { Accept: "application/json" },
			limit: 256 * 1024,
			timeoutMs: options.timeoutMs ?? 500,
			signal: options.signal,
		});
		if (!bytes) continue;
		try {
			const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
			found.push({
				kind: target.kind,
				baseUrl: `http://127.0.0.1:${target.port}${target.apiBasePath ?? "/v1"}`,
				models: extractModelIds(parsed),
			});
		} catch {
			// Malformed JSON from an unrelated local port is ignored.
		}
	}
	return found;
}
