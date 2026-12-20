/**
 * Gemini 2.5+ and codenamed Antigravity Gemini releases (`gemini-helium*`,
 * `gemini-pro-orchestrator*`, `gemini-flash-worker*`) reject a replayed
 * function call that has no thought signature ("Function call is missing a
 * thought_signature"). Pi's converter keeps a signature only when the same
 * provider and model produced it, so a history from another model reaches the
 * backend unsigned. Google documents this sentinel for that case:
 * https://ai.google.dev/gemini-api/docs/thought-signatures
 */
export const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

const GEMINI_VERSION_RE = /^gemini-(?:live-)?(\d+)(?:\.(\d+))?(?=$|-)/i;
const CODENAMED_GEMINI_RE = /^gemini-([a-z]{2,})(?=$|-)/i;
const LEGACY_UNNUMBERED_GEMINI = new Set(["gemini-pro", "gemini-pro-vision", "gemini-ultra"]);

interface Part { functionCall?: unknown; thoughtSignature?: unknown }
interface Content { role?: string; parts?: Part[] }

/**
 * Whether `modelId` requires a thought signature on replayed function calls:
 * Gemini 2.5+ numbered releases, or modern codenamed Gemini releases such as
 * `gemini-helium`, `gemini-pro-orchestrator*`, and `gemini-flash-worker*`.
 */
export function requiresThoughtSignature(modelId: string): boolean {
	const lower = modelId.toLowerCase();
	if (!lower.startsWith("gemini-")) return false;
	const numbered = GEMINI_VERSION_RE.exec(lower);
	if (numbered) {
		const major = Number.parseInt(numbered[1]!, 10);
		const minor = numbered[2] !== undefined ? Number.parseInt(numbered[2], 10) : 0;
		return major > 2 || (major === 2 && minor >= 5);
	}
	if (LEGACY_UNNUMBERED_GEMINI.has(lower) || lower === "gemini-live-") return false;
	return CODENAMED_GEMINI_RE.test(lower);
}

/**
 * Mark the first unsigned function call of each model turn with the sentinel.
 *
 * Only the first call of a turn is validated; later parallel calls carry no
 * signature in a genuine response either. The array is changed in place.
 */
export function signReplayedFunctionCalls(modelId: string, contents: Content[]): void {
	if (!requiresThoughtSignature(modelId)) return;
	for (const content of contents) {
		if (content.role !== "model" || !content.parts) continue;
		const first = content.parts.find((part) => part.functionCall !== undefined);
		if (first && !first.thoughtSignature) first.thoughtSignature = SKIP_THOUGHT_SIGNATURE;
	}
}
