/**
 * Merges Pi's bundled Mistral catalog with newer chat models cached in
 * `models-store.json`.
 *
 * Security boundary: cached JSON is treated as untrusted input. File size is
 * capped at 2 MiB, every numeric/string field is strictly validated, and each
 * accepted entry is projected into a fresh allowlisted object — NEVER copying
 * `headers` or arbitrary properties into `extension.models` (because Pi passes
 * `extensionModel.headers` through `resolveConfigValue`, which executes `!`
 * shell commands and interpolates `$ENV` variables).
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getModels, type Model } from "@earendil-works/pi-ai/compat";
import { getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { selectMistralCatalog } from "../mistral/provider.ts";
import { AUDIENCE } from "./oauth.ts";

type CachedMistralModel = Model<"mistral-conversations">;

const MAX_STORE_BYTES = 2 * 1024 * 1024;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

function isNonNegativeFinite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveFinite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function sanitizeDisplayName(value: string): string {
	return value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 160);
}

/** Validate and project a single cached entry into a clean allowlisted Model (no `headers`). */
export function sanitizeCachedMistralModel(value: unknown): CachedMistralModel | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	if (raw.type !== undefined && raw.type !== "chat") return null;
	if (raw.provider !== "mistral" || raw.api !== "mistral-conversations" || raw.baseUrl !== AUDIENCE) return null;
	if (typeof raw.id !== "string" || !MODEL_ID_RE.test(raw.id)) return null;
	if (typeof raw.name !== "string") return null;
	const name = sanitizeDisplayName(raw.name) || raw.id;
	if (typeof raw.reasoning !== "boolean") return null;
	if (!Array.isArray(raw.input) || raw.input.length === 0) return null;
	const input = raw.input.filter((m): m is "text" | "image" => m === "text" || m === "image");
	if (input.length !== raw.input.length) return null;
	if (!raw.cost || typeof raw.cost !== "object" || Array.isArray(raw.cost)) return null;
	const cost = raw.cost as Record<string, unknown>;
	if (!isNonNegativeFinite(cost.input) || !isNonNegativeFinite(cost.output) ||
		!isNonNegativeFinite(cost.cacheRead) || !isNonNegativeFinite(cost.cacheWrite)) {
		return null;
	}
	if (!isPositiveFinite(raw.contextWindow) || !isPositiveFinite(raw.maxTokens)) return null;

	const clean: Record<string, unknown> = {
		id: raw.id,
		name,
		api: "mistral-conversations",
		provider: "mistral",
		baseUrl: AUDIENCE,
		reasoning: raw.reasoning,
		input,
		cost: {
			input: cost.input,
			output: cost.output,
			cacheRead: cost.cacheRead,
			cacheWrite: cost.cacheWrite,
		},
		contextWindow: raw.contextWindow,
		maxTokens: raw.maxTokens,
	};
	if (raw.thinkingLevelMap && typeof raw.thinkingLevelMap === "object" && !Array.isArray(raw.thinkingLevelMap)) {
		const map: Record<string, string> = {};
		for (const [k, v] of Object.entries(raw.thinkingLevelMap as Record<string, unknown>)) {
			if (typeof v === "string" && /^[a-z0-9_-]{1,32}$/i.test(k) && /^[a-z0-9_-]{1,32}$/i.test(v)) {
				map[k] = v;
			}
		}
		if (Object.keys(map).length > 0) clean.thinkingLevelMap = map;
	}
	return clean as unknown as CachedMistralModel;
}

function readCachedMistralModels(agentDir: string): CachedMistralModel[] {
	try {
		const path = join(agentDir, "models-store.json");
		const info = statSync(path);
		if (!info.isFile() || info.size > MAX_STORE_BYTES) return [];
		const entry = JSON.parse(readFileSync(path, "utf8"))?.mistral;
		const builtInTimestamp = getBuiltinModelDataGeneratedAt() ?? 0;
		if (!Array.isArray(entry?.models) || typeof entry.lastModified !== "number" ||
			!(entry.lastModified > builtInTimestamp)) {
			return [];
		}
		const models: CachedMistralModel[] = [];
		for (const item of entry.models) {
			const clean = sanitizeCachedMistralModel(item);
			if (clean) models.push(clean);
		}
		return models;
	} catch {
		return [];
	}
}

export function loadMistralVibeCatalog(agentDir = getAgentDir()) {
	const models = new Map(getModels("mistral").map((model) => [model.id, model]));
	for (const model of readCachedMistralModels(agentDir)) models.set(model.id, model);
	return selectMistralCatalog([...models.values()]);
}
