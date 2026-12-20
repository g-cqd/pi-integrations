import assert from "node:assert/strict";
import { test } from "bun:test";
import { normalizeContext, Type, type Model } from "@earendil-works/pi-ai/compat";
import {
	AgyConversation, API_ID, buildEnvelope, buildGeminiRequest, createAgyStreamSimple, encodeApiKey,
} from "../../src/domains/agy/stream.ts";
import { agyUserAgent, CLIENT_CHANGELIST, CLIENT_VERSION } from "../../src/domains/agy/cloudcode.ts";
import { requiresThoughtSignature, SKIP_THOUGHT_SIGNATURE } from "../../src/domains/agy/thought-signature.ts";

/**
 * Closed-loop local replay tests modeled directly on the live `agy 1.6.1`
 * mitmproxy capture of `gemini-helium-low` (multi-turn tool call where Cloud
 * Code replies with `modelVersion: "gemini-4-helium"` and a `thoughtSignature`
 * on the functionCall part, and enforces `thoughtSignature` on turn 2).
 *
 * Makes zero external network calls: the in-process fake Cloud Code backend
 * strictly validates every wire invariant (UA, envelope, `thoughtSignature`
 * presence on turn 2, `systemInstruction.role === "user"`, uppercase Gemini
 * OpenAPI tool schemas, `writeTrajectoryAcls` before turn 1, and step indexing).
 */

const BASE = "https://daily-cloudcode-pa.googleapis.com";
const PROJECT = "aicode-consumers";
const TOKEN = "ya29.synthetic-closed-loop-token";

const heliumModel: Model<never> = {
	id: "gemini-helium-low",
	name: "Gemini Helium (Low)",
	api: API_ID,
	provider: "agy-subscription",
	baseUrl: BASE,
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 262_144,
} as never;

const listTool = {
	name: "codemode",
	description: "Run a script",
	parameters: Type.Object({ code: Type.String() }),
};

function sseFrames(...frames: unknown[]): Response {
	const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

test("closed-loop agy 1.6.1 helium replay: ACL, tool call, signature replay across modelVersion mismatch, and turn-2 answer", async () => {
	const recorded: Array<{ url: string; headers: Headers; body: Record<string, any> }> = [];

	// Strict local fake Cloud Code server: rejects turn 2 with HTTP 400 if any
	// Gemini functionCall part lacks a thoughtSignature (reproducing the real failure).
	const fakeCloudCode = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		const headers = new Headers(init?.headers);
		const body = JSON.parse(String(init?.body ?? "{}"));
		recorded.push({ url, headers, body });

		assert.equal(headers.get("authorization"), `Bearer ${TOKEN}`);
		assert.equal(headers.get("user-agent"), agyUserAgent(CLIENT_VERSION));
		assert.match(headers.get("user-agent")!, new RegExp(`antigravity/cli/${CLIENT_VERSION} .*cl=${CLIENT_CHANGELIST}`));
		assert.equal(init?.redirect, "error");

		if (url.endsWith("/v1internal:writeTrajectoryAcls")) {
			assert.ok(typeof body.trajectoryId === "string" && body.trajectoryId.length > 0);
			return new Response("{}", { status: 200 });
		}

		assert.ok(url.endsWith("/v1internal:streamGenerateContent?alt=sse"));
		assert.equal(body.userAgent, "antigravity");
		assert.equal(body.requestType, "agent");
		assert.equal(body.request.systemInstruction.role, "user");
		assert.equal(body.request.tools[0].functionDeclarations[0].parameters.type, "OBJECT");
		assert.equal(body.request.generationConfig.thinkingConfig.thinkingLevel, "LOW");

		// Enforce Google's real Cloud Code thought_signature requirement on all replayed model functionCalls.
		const modelTurns = (body.request.contents as any[]).filter((c) => c.role === "model");
		for (const turn of modelTurns) {
			const firstCall = (turn.parts as any[]).find((p) => p.functionCall !== undefined);
			if (firstCall && !firstCall.thoughtSignature) {
				return new Response(JSON.stringify({
					error: {
						code: 400,
						status: "INVALID_ARGUMENT",
						message: `Function call is missing a thought_signature in functionCall parts. Additional data, function call \`${firstCall.functionCall.name}\`.`,
					},
				}), { status: 400 });
			}
		}

		// Turn 1: return a functionCall with modelVersion "gemini-4-helium" (real agy 1.6.1 capture shape).
		if (modelTurns.length === 0) {
			return sseFrames(
				{
					response: {
						modelVersion: "gemini-4-helium",
						responseId: "resp-helium-1",
						candidates: [{
							content: {
								role: "model",
								parts: [{
									functionCall: { id: "call_1", name: "codemode", args: { code: "return 2" } },
									thoughtSignature: "UkVBTF9IRUxJVU1fU0lHX0JBU0U2NA==",
								}],
							},
						}],
					},
				},
				{
					response: {
						modelVersion: "gemini-4-helium",
						candidates: [{ content: { role: "model", parts: [{ text: "" }] }, finishReason: "STOP" }],
						usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 12, thoughtsTokenCount: 5, totalTokenCount: 117 },
					},
				},
			);
		}

		// Turn 2: verify the functionCall carries its thoughtSignature, then answer.
		return sseFrames(
			{
				response: {
					modelVersion: "gemini-4-helium",
					responseId: "resp-helium-2",
					candidates: [{ content: { role: "model", parts: [{ text: "2" }] } }],
				},
			},
			{
				response: {
					modelVersion: "gemini-4-helium",
					candidates: [{ content: { role: "model", parts: [{ text: "", thoughtSignature: "FINAL_TEXT_SIG" }] }, finishReason: "STOP" }],
					usageMetadata: { promptTokenCount: 140, candidatesTokenCount: 1, thoughtsTokenCount: 2, totalTokenCount: 143 },
				},
			},
		);
	}) as typeof fetch;

	const conversation = new AgyConversation({
		cascadeId: "cas-helium",
		trajectoryId: "traj-helium",
		sessionId: "2984037596432003768",
		writesAcl: true,
		nowMillis: () => 1_797_767_204_163,
	});
	const streamSimple = createAgyStreamSimple({ baseUrl: BASE, fetchImpl: fakeCloudCode, conversation });
	const apiKey = encodeApiKey(TOKEN, PROJECT);

	// Turn 1
	const ctx1 = normalizeContext({
		systemPrompt: "You are a helpful agent.",
		tools: [listTool],
		messages: [{ role: "user", content: "Count files", timestamp: 0 }],
	});
	const s1 = streamSimple(heliumModel, ctx1, { apiKey });
	for await (const _ of s1) { /* drain */ }
	const msg1 = await s1.result();
	assert.equal(msg1.stopReason, "toolUse");
	assert.equal((msg1.content[0] as any).thoughtSignature, "UkVBTF9IRUxJVU1fU0lHX0JBU0U2NA==");

	// Turn 2 (also test foreign-provider unsigned replay to prove helium gets the sentinel!)
	const ctx2 = normalizeContext({
		systemPrompt: "You are a helpful agent.",
		tools: [listTool],
		messages: [
			{ role: "user", content: "Count files", timestamp: 0 },
			msg1,
			{ role: "toolResult", toolCallId: "call_1", toolName: "codemode", content: [{ type: "text", text: "2" }], isError: false, timestamp: 1 },
		],
	});
	const s2 = streamSimple(heliumModel, ctx2, { apiKey });
	for await (const _ of s2) { /* drain */ }
	const msg2 = await s2.result();
	assert.equal(msg2.stopReason, "stop");
	assert.equal((msg2.content[0] as any).text, "2");

	// Verify call sequence: 1 ACL + 2 streamGenerateContent calls; ACL is one-shot.
	assert.equal(recorded.length, 3);
	assert.ok(recorded[0]!.url.endsWith("/v1internal:writeTrajectoryAcls"));
	assert.equal(recorded[1]!.body.requestId, "agent/cas-helium/1797767204163/traj-helium/1");
	assert.equal(recorded[2]!.body.requestId, "agent/cas-helium/1797767204163/traj-helium/2");
	assert.equal(recorded[2]!.body.request.contents[1].parts[0].thoughtSignature, "UkVBTF9IRUxJVU1fU0lHX0JBU0U2NA==");

	// Unsigned foreign history replayed to gemini-helium-low MUST get the sentinel.
	assert.equal(requiresThoughtSignature("gemini-helium"), true);
	assert.equal(requiresThoughtSignature("gemini-helium-low"), true);
	assert.equal(requiresThoughtSignature("gemini-helium-tiered-xhigh"), true);
	assert.equal(requiresThoughtSignature("gemini-pro"), false);
	const unsignedReq = buildGeminiRequest(heliumModel, normalizeContext({
		messages: [
			{ role: "user", content: "run", timestamp: 0 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "c1", name: "codemode", arguments: {} }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-opus-5-5",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 0,
			},
			{ role: "toolResult", toolCallId: "c1", toolName: "codemode", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 1 },
		],
	}), undefined) as any;
	assert.equal(unsignedReq.contents[1].parts[0].thoughtSignature, SKIP_THOUGHT_SIGNATURE);
	const env = buildEnvelope(heliumModel, unsignedReq, PROJECT, conversation.nextTurn(heliumModel.id));
	assert.equal(env.userAgent, "antigravity");
});
