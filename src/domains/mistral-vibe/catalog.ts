import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getModels, type Model } from "@earendil-works/pi-ai/compat";
import { getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { selectMistralCatalog } from "../mistral/provider.ts";
import { AUDIENCE } from "./oauth.ts";

type CachedMistralModel = Model<"mistral-conversations">;

function isCachedMistralModel(value: unknown): value is CachedMistralModel {
	if (!value || typeof value !== "object") return false;
	const model = value as Partial<CachedMistralModel>;
	return (model.type === undefined || model.type === "chat") && model.provider === "mistral" &&
		model.api === "mistral-conversations" && model.baseUrl === AUDIENCE &&
		typeof model.id === "string" && model.id.length > 0 && typeof model.name === "string" &&
		typeof model.reasoning === "boolean" && Array.isArray(model.input) &&
		!!model.cost && Number.isFinite(model.contextWindow) && Number.isFinite(model.maxTokens);
}

function readCachedMistralModels(agentDir: string): CachedMistralModel[] {
	try {
		const entry = JSON.parse(readFileSync(join(agentDir, "models-store.json"), "utf8"))?.mistral;
		const builtInTimestamp = getBuiltinModelDataGeneratedAt() ?? 0;
		if (!Array.isArray(entry?.models) || !(entry.lastModified > builtInTimestamp)) return [];
		return entry.models.filter(isCachedMistralModel);
	} catch {
		return [];
	}
}

export function loadMistralVibeCatalog(agentDir = getAgentDir()) {
	const models = new Map(getModels("mistral").map((model) => [model.id, model]));
	for (const model of readCachedMistralModels(agentDir)) models.set(model.id, model);
	return selectMistralCatalog([...models.values()]);
}
