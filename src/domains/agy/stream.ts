/**
 * Inference for the Antigravity subscription over `cloudcode-pa`.
 *
 * Aligned with `agy 1.5.26` wire captures (matching Ask's `AgyRequestEncoder`,
 * `AgyConversation`, `AgyToolSchema`, `AgyExchange`, and `AgyThoughtSignature`):
 *   - envelope `userAgent: "antigravity"`, `requestType: "agent"`,
 *     `requestId: "agent/<cascadeId>/<epochMs>/<trajectoryId>/<stepIndex>"`
 *   - `systemInstruction` carries `role: "user"`
 *   - tool declarations use uppercase Gemini OpenAPI `parameters` schemas
 *   - `thinkingConfig` carries `includeThoughts: true` and `thinkingLevel`
 *   - `sessionId` and `labels` track per-conversation trajectory & step state
 *   - optional one-shot best-effort `/v1internal:writeTrajectoryAcls` before turn 1
 *   - Gemini 2.5+ and orchestrator/worker calls sign replayed unsigned tool calls
 */
import {
	calculateCost, createAssistantMessageEventStream,
	type Model, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai/compat";
import { buildBaseOptions } from "@earendil-works/pi-ai/api/simple-options";
import {
	convertMessages, isThinkingPart, mapStopReasonString, retainThoughtSignature,
} from "@earendil-works/pi-ai/api/google-shared";
import { collapseSystemMessages, getCurrentTools, getInitialSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import { getSystemMessageText } from "@earendil-works/pi-ai/utils/text";
import { sanitizeSurrogates } from "@earendil-works/pi-ai/utils/sanitize-unicode";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { iterateSse, validSecret, type FetchImplementation } from "../../shared/index.ts";
import {
	CLIENT_VERSION, describeFailure, PROJECT_ID_RE, requestHeaders, writeTrajectoryAcls,
} from "./cloudcode.ts";
import { signReplayedFunctionCalls } from "./thought-signature.ts";
import { toGeminiToolParameters } from "./tool-schema.ts";
import type { AgyVersionResolver } from "./versions.ts";

export const API_ID = "agy-cloudcode";
export const ENVELOPE_USER_AGENT = "antigravity";
const HEADER_TIMEOUT_MS = 120_000;
const ERROR_BODY_LIMIT = 64 * 1024;
const BLOCK_REASON_RE = /^[A-Z_]{3,64}$/;

/** What getApiKey encodes: Pi passes only a string to the streamer, so the project rides along. */
export function encodeApiKey(token: string, projectId: string): string {
	return JSON.stringify({ token, projectId });
}

export function decodeApiKey(value: string | undefined): { token: string; projectId: string } {
	let parsed: unknown;
	try { parsed = value ? JSON.parse(value) : undefined; } catch { /* fall through */ }
	const p = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined;
	if (!p || !validSecret(p.token)) throw new Error("No Antigravity access token. Run /login.");
	if (typeof p.projectId !== "string" || !PROJECT_ID_RE.test(p.projectId)) {
		throw new Error("This Antigravity sign-in has no Cloud Code project. Run /login again.");
	}
	return { token: p.token, projectId: p.projectId };
}

type Json = Record<string, unknown>;

export interface AgyTurnSnapshot {
	cascadeId: string;
	trajectoryId: string;
	sessionId: string;
	requestIndex: number;
	stepIndex: number;
	timestampMillis: number;
	usedClaude: boolean;
	usedNonGemini: boolean;
	requestId: string;
	labelRequestId: string;
}

function randomSignedInt64String(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return view.getBigInt64(0, false).toString();
}

/** Per-conversation trajectory, session, and step state matching `agy 1.5.26`. */
export class AgyConversation {
	readonly cascadeId: string;
	readonly trajectoryId: string;
	readonly sessionId: string;
	readonly writesAcl: boolean;
	private readonly nowMillis: () => number;
	private requestIndex = 0;
	private stepIndex = 0;
	private usedClaude = false;
	private usedNonGemini = false;
	private aclClaimed = false;

	constructor(options: {
		cascadeId?: string;
		trajectoryId?: string;
		sessionId?: string;
		writesAcl?: boolean;
		nowMillis?: () => number;
	} = {}) {
		this.cascadeId = options.cascadeId ?? crypto.randomUUID().toLowerCase();
		this.trajectoryId = options.trajectoryId ?? crypto.randomUUID().toLowerCase();
		this.sessionId = options.sessionId ?? randomSignedInt64String();
		this.writesAcl = options.writesAcl ?? false;
		this.nowMillis = options.nowMillis ?? Date.now;
	}

	claimAcl(): string | undefined {
		if (!this.writesAcl || this.aclClaimed) return undefined;
		this.aclClaimed = true;
		return this.trajectoryId;
	}

	nextTurn(modelId: string): AgyTurnSnapshot {
		const lower = modelId.toLowerCase();
		if (lower.startsWith("claude-")) this.usedClaude = true;
		if (!lower.startsWith("gemini-")) this.usedNonGemini = true;
		const requestIndex = this.requestIndex++;
		const stepIndex = ++this.stepIndex;
		const timestampMillis = Math.trunc(this.nowMillis());
		return {
			cascadeId: this.cascadeId,
			trajectoryId: this.trajectoryId,
			sessionId: this.sessionId,
			requestIndex,
			stepIndex,
			timestampMillis,
			usedClaude: this.usedClaude,
			usedNonGemini: this.usedNonGemini,
			requestId: `agent/${this.cascadeId}/${timestampMillis}/${this.trajectoryId}/${stepIndex}`,
			labelRequestId: `${this.trajectoryId}-${requestIndex}`,
		};
	}
}

const WIRE_THINKING_LEVEL: Record<string, string> = {
	minimal: "MINIMAL",
	low: "LOW",
	medium: "MEDIUM",
	high: "HIGH",
};

function thinkingLevelFor(modelId: string, reasoning?: string): string | undefined {
	if (reasoning && WIRE_THINKING_LEVEL[reasoning.toLowerCase()]) {
		return WIRE_THINKING_LEVEL[reasoning.toLowerCase()];
	}
	const lower = modelId.toLowerCase();
	for (const [suffix, wire] of Object.entries(WIRE_THINKING_LEVEL)) {
		if (lower.endsWith(`-${suffix}`) && lower.length > suffix.length + 1) return wire;
	}
	return undefined;
}

/** The inner, standard Gemini request aligned with `agy 1.5.26`. */
export function buildGeminiRequest(
	model: Model<never>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	turn?: AgyTurnSnapshot,
): Json {
	const normalized = collapseSystemMessages(context);
	const base = buildBaseOptions(model as never, normalized as never, options as never, undefined);
	const contents = convertMessages(model as never, normalized as never);
	signReplayedFunctionCalls(model.id, contents as never);
	const initialSystem = getInitialSystemMessage(normalized.messages as never);
	const tools = getCurrentTools(normalized.messages as never);

	const generationConfig: Json = {};
	if (base.temperature !== undefined) generationConfig.temperature = base.temperature;
	if (base.maxTokens !== undefined) generationConfig.maxOutputTokens = base.maxTokens;
	if (model.reasoning) {
		const level = thinkingLevelFor(model.id, options?.reasoning);
		generationConfig.thinkingConfig = {
			includeThoughts: true,
			...(level ? { thinkingLevel: level } : {}),
		};
	}

	const request: Json = { contents };
	const systemText = initialSystem ? getSystemMessageText(initialSystem as never) : "";
	if (systemText) request.systemInstruction = { role: "user", parts: [{ text: sanitizeSurrogates(systemText) }] };
	if (tools.length > 0) {
		request.tools = [{
			functionDeclarations: tools.map((tool) => ({
				name: tool.name,
				description: tool.description,
				parameters: toGeminiToolParameters(tool.parameters),
			})),
		}];
	}
	if (Object.keys(generationConfig).length > 0) request.generationConfig = generationConfig;
	if (turn) {
		request.sessionId = turn.sessionId;
		request.labels = {
			cascade_id: turn.cascadeId,
			last_step_index: String(turn.stepIndex),
			request_id: turn.labelRequestId,
			root_cascade_id: turn.cascadeId,
			trajectory_id: turn.trajectoryId,
			trajectory_source: "CORTEX_TRAJECTORY_SOURCE_CLI",
			used_claude: turn.usedClaude ? "true" : "false",
			used_claude_conservative: turn.usedClaude ? "true" : "false",
			used_non_gemini_model: turn.usedNonGemini ? "true" : "false",
		};
	}
	return request;
}

export function buildEnvelope(
	model: Model<never>,
	request: Json,
	projectId: string,
	newIdOrTurn: (() => string) | AgyTurnSnapshot,
): Json {
	const requestId = typeof newIdOrTurn === "function" ? `agent/${newIdOrTurn()}` : newIdOrTurn.requestId;
	return {
		project: projectId,
		requestId,
		model: model.id,
		userAgent: ENVELOPE_USER_AGENT,
		requestType: "agent",
		request,
	};
}

let toolCallCounter = 0;

interface Deps {
	baseUrl: string;
	fetchImpl?: FetchImplementation;
	now?: () => number;
	newId?: () => string;
	versions?: AgyVersionResolver;
	conversation?: AgyConversation;
	writesAcl?: boolean;
}

/**
 * Read at most `limit` bytes of an error body, for a diagnostic message.
 * Raced against `signal` so a stalled error body cannot hang the caller.
 */
async function readBounded(response: Response, limit: number, signal?: AbortSignal): Promise<string> {
	try {
		const reader = response.body?.getReader();
		if (!reader) return "";
		const chunks: Uint8Array[] = []; let size = 0;
		let onAbort: (() => void) | undefined;
		try {
			while (size < limit) {
				if (signal?.aborted) return "";
				const abortRace = new Promise<never>((_, reject) => {
					const listener = () => reject(signal?.reason ?? new Error("aborted"));
					onAbort = listener;
					if (signal?.aborted) listener();
					else signal?.addEventListener("abort", listener, { once: true });
				});
				const step = signal ? await Promise.race([reader.read(), abortRace]) : await reader.read();
				if (onAbort) signal?.removeEventListener("abort", onAbort);
				if (step.done) break;
				chunks.push(step.value); size += step.value.byteLength;
			}
		} finally {
			if (onAbort && signal) signal.removeEventListener("abort", onAbort);
			await reader.cancel().catch(() => {});
			reader.releaseLock();
		}
		const bytes = new Uint8Array(size); let offset = 0;
		for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength; }
		return new TextDecoder().decode(bytes).slice(0, limit);
	} catch { return ""; }
}

export function createAgyStreamSimple(deps: Deps): NonNullable<ProviderConfig["streamSimple"]> {
	const now = deps.now ?? Date.now;
	const conversation = deps.conversation ?? new AgyConversation({
		writesAcl: deps.writesAcl ?? false,
		nowMillis: now,
	});
	return (model, context, options) => {
		const stream = createAssistantMessageEventStream();
		const output: Json & { content: Array<Json>; usage: Json; stopReason: string } = {
			role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "pending", timestamp: now(),
		};
		const push = (event: unknown) => stream.push(event as never);
		(async () => {
			let cleanup: (() => void) | undefined;
			try {
				options?.signal?.throwIfAborted();
				const { token, projectId } = decodeApiKey(options?.apiKey);
				const version = deps.versions ? await deps.versions(options?.signal) : CLIENT_VERSION;
				const turn = conversation.nextTurn(model.id);
				const request = buildGeminiRequest(model as never, context, options, turn);
				let envelope: unknown = buildEnvelope(model as never, request, projectId, deps.newId ?? turn);
				const replaced = await options?.onPayload?.(envelope, model);
				if (replaced !== undefined) envelope = replaced;

				const aclTrajectoryId = conversation.claimAcl();
				if (aclTrajectoryId) {
					await writeTrajectoryAcls(token, aclTrajectoryId, {
						baseUrl: deps.baseUrl,
						version,
						fetchImpl: deps.fetchImpl,
						signal: options?.signal,
					});
					options?.signal?.throwIfAborted();
				}

				// Bound only the wait for response headers; the stream itself runs until done or aborted.
				const controller = new AbortController();
				const link = () => controller.abort(options?.signal?.reason);
				options?.signal?.addEventListener("abort", link, { once: true });
				cleanup = () => options?.signal?.removeEventListener("abort", link);
				const timer = setTimeout(() => controller.abort(new Error("Antigravity did not respond in time.")), HEADER_TIMEOUT_MS);
				let response: Response;
				try {
					response = await (deps.fetchImpl ?? fetch)(`${deps.baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
						method: "POST",
						headers: requestHeaders(token, version),
						body: JSON.stringify(envelope), redirect: "error", signal: controller.signal,
					});
				} catch {
					options?.signal?.throwIfAborted();
					if (controller.signal.aborted) throw new Error("Antigravity did not respond in time.");
					throw new Error("Antigravity network request failed.");
				} finally { clearTimeout(timer); }
				if (!response.ok) {
					throw new Error(describeFailure("Antigravity request", response.status, response.headers,
						await readBounded(response, ERROR_BODY_LIMIT, options?.signal)));
				}
				if (!response.body) throw new Error("Antigravity returned an empty stream.");
				push({ type: "start", partial: output });

				let current: ({ type: "text"; text: string; textSignature?: string } | { type: "thinking"; thinking: string; thinkingSignature?: string }) | null = null;
				const blocks = output.content;
				const index = () => blocks.length - 1;
				const closeCurrent = () => {
					if (!current) return;
					if (current.type === "text") push({ type: "text_end", contentIndex: index(), content: current.text, partial: output });
					else push({ type: "thinking_end", contentIndex: index(), content: current.thinking, partial: output });
					current = null;
				};

				for await (const sse of iterateSse(response.body, options?.signal)) {
					if (sse.data === "[DONE]") continue;
					let json: Json;
					try { json = JSON.parse(sse.data) as Json; } catch { throw new Error("Invalid Antigravity stream event."); }
					if (json.error && typeof json.error === "object") {
						throw new Error(describeFailure("Antigravity stream", 500, {}, JSON.stringify({ error: json.error })));
					}
					const chunk = (json.response && typeof json.response === "object" ? json.response : json) as Json;
					await options?.onProviderStreamEvent?.(chunk, model);
					if (typeof chunk.responseId === "string") output.responseId ||= chunk.responseId;

					const feedback = chunk.promptFeedback as { blockReason?: unknown } | undefined;
					if (typeof feedback?.blockReason === "string" && BLOCK_REASON_RE.test(feedback.blockReason) && feedback.blockReason !== "BLOCKED_REASON_UNSPECIFIED") {
						output.rawStopReason = feedback.blockReason;
						throw new Error(`The request was blocked by the provider (${feedback.blockReason}).`);
					}

					const candidate = (Array.isArray(chunk.candidates) ? chunk.candidates[0] : undefined) as Json | undefined;
					const parts = ((candidate?.content as Json | undefined)?.parts ?? []) as Array<Json>;
					for (const part of Array.isArray(parts) ? parts : []) {
						if (typeof part.text === "string") {
							const thinking = isThinkingPart(part as never);
							if (!current || (thinking && current.type !== "thinking") || (!thinking && current.type !== "text")) {
								closeCurrent();
								if (thinking) {
									current = { type: "thinking", thinking: "" };
									blocks.push(current);
									push({ type: "thinking_start", contentIndex: index(), partial: output });
								} else {
									current = { type: "text", text: "" };
									blocks.push(current);
									push({ type: "text_start", contentIndex: index(), partial: output });
								}
							}
							const signature = typeof part.thoughtSignature === "string" ? part.thoughtSignature : undefined;
							if (current.type === "thinking") {
								current.thinking += part.text;
								current.thinkingSignature = retainThoughtSignature(current.thinkingSignature, signature);
								push({ type: "thinking_delta", contentIndex: index(), delta: part.text, partial: output });
							} else {
								current.text += part.text;
								current.textSignature = retainThoughtSignature(current.textSignature, signature);
								push({ type: "text_delta", contentIndex: index(), delta: part.text, partial: output });
							}
						}
						const call = part.functionCall as { id?: unknown; name?: unknown; args?: unknown } | undefined;
						if (call && typeof call === "object") {
							closeCurrent();
							const provided = typeof call.id === "string" && call.id ? call.id : undefined;
							const duplicate = provided !== undefined && blocks.some((b) => b.type === "toolCall" && b.id === provided);
							const name = typeof call.name === "string" ? call.name : "";
							const id = provided && !duplicate ? provided : `${name}_${now()}_${++toolCallCounter}`;
							const toolCall = {
								type: "toolCall", id, name,
								arguments: call.args && typeof call.args === "object" ? call.args : {},
								...(typeof part.thoughtSignature === "string" && part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
							};
							blocks.push(toolCall);
							push({ type: "toolcall_start", contentIndex: index(), partial: output });
							push({ type: "toolcall_delta", contentIndex: index(), delta: JSON.stringify(toolCall.arguments), partial: output });
							push({ type: "toolcall_end", contentIndex: index(), toolCall, partial: output });
						}
					}
					if (typeof candidate?.finishReason === "string") {
						output.rawStopReason = candidate.finishReason;
						output.stopReason = mapStopReasonString(candidate.finishReason);
						if (blocks.some((b) => b.type === "toolCall") && output.stopReason === "stop") output.stopReason = "toolUse";
					}
					const usage = chunk.usageMetadata as Json | undefined;
					if (usage && typeof usage === "object") {
						const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
						output.usage = {
							input: n(usage.promptTokenCount) - n(usage.cachedContentTokenCount),
							output: n(usage.candidatesTokenCount) + n(usage.thoughtsTokenCount),
							cacheRead: n(usage.cachedContentTokenCount), cacheWrite: 0, reasoning: n(usage.thoughtsTokenCount),
							totalTokens: n(usage.totalTokenCount),
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						};
						calculateCost(model as never, output.usage as never);
					}
				}
				closeCurrent();
				options?.signal?.throwIfAborted();
				if (output.stopReason === "pending") throw new Error("The Antigravity stream ended without a finish reason.");
				if (output.stopReason === "aborted" || output.stopReason === "error") {
					throw new Error(output.rawStopReason ? `Provider stopped with: ${String(output.rawStopReason)}` : "An unknown error occurred");
				}
				push({ type: "done", reason: output.stopReason, message: output });
				stream.end();
			} catch (error) {
				output.stopReason = options?.signal?.aborted ? "aborted" : "error";
				output.errorMessage = error instanceof Error ? error.message : "Antigravity request failed.";
				push({ type: "error", reason: output.stopReason, error: output });
				stream.end();
			} finally {
				cleanup?.();
			}
		})();
		return stream;
	};
}
