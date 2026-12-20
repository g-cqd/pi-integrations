import { browserUrl } from "../../shared/index.ts";
import { KNOWN_COPILOT_VERSION, type CopilotClientVersion } from "./versions.ts";

// Aligned with live VS Code 1.149.1 / built-in copilot-chat 0.77.0 captures
// (also refreshed hourly by CopilotVersions in versions.ts).
export const CLIENT_ID = "01ab8ac9400c4e429b23";
export const DEFAULT_API_URL = "https://api.githubcopilot.com";
export const EDITOR_VERSION = KNOWN_COPILOT_VERSION.vscode;
export const PLUGIN_VERSION = KNOWN_COPILOT_VERSION.chat;
export const USER_AGENT = `GitHubCopilotChat/${PLUGIN_VERSION}`;
export const COPILOT_API_VERSION = "2026-08-01";
export const TOKEN_API_VERSION = "2025-04-01";

export function copilotUserAgent(version: CopilotClientVersion = KNOWN_COPILOT_VERSION): string {
	return `GitHubCopilotChat/${version.chat}`;
}

/** Never forward credentials to arbitrary origins supplied by a token/catalog. */
export function copilotApiUrl(value: unknown): string {
	const url = new URL(browserUrl(value));
	if ((url.hostname !== "githubcopilot.com" && !url.hostname.endsWith(".githubcopilot.com")) ||
		url.port || url.pathname !== "/" || url.search || url.hash) throw new Error("Untrusted Copilot API endpoint.");
	return url.origin;
}

export interface InstallationIdentity { machineId: string; deviceId: string }

/** Shared VS Code Copilot client headers (base set for catalog and chat requests). */
export function clientHeaders(
	identity: InstallationIdentity,
	sessionId: string,
	version: CopilotClientVersion = KNOWN_COPILOT_VERSION,
): Record<string, string> {
	return {
		"User-Agent": copilotUserAgent(version),
		"Editor-Version": `vscode/${version.vscode}`,
		"Editor-Plugin-Version": `copilot-chat/${version.chat}`,
		"Copilot-Integration-Id": "vscode-chat",
		"VScode-MachineId": identity.machineId,
		"Editor-Device-Id": identity.deviceId,
		"VScode-SessionId": sessionId,
		"X-GitHub-Api-Version": COPILOT_API_VERSION,
	};
}

/** Catalog (`/models`) headers matching VS Code 1.149.1's `copilot-chat/0.77.0`. */
export function modelHeaders(
	identity: InstallationIdentity,
	sessionId: string,
	version: CopilotClientVersion = KNOWN_COPILOT_VERSION,
	requestId: string = crypto.randomUUID(),
): Record<string, string> {
	return {
		...clientHeaders(identity, sessionId, version),
		Accept: "application/json",
		"X-Request-Id": requestId,
		"OpenAI-Intent": "model-access",
		"X-Interaction-Type": "model-access",
		"X-Agent-Task-Id": requestId,
	};
}

/** Chat inference headers matching VS Code 1.149.1: stable interaction + task IDs across a tool loop. */
export function chatHeaders(
	identity: InstallationIdentity,
	sessionId: string,
	interactionId: string,
	userInitiated: boolean,
	version: CopilotClientVersion = KNOWN_COPILOT_VERSION,
): Record<string, string> {
	return {
		...clientHeaders(identity, sessionId, version),
		"OpenAI-Intent": "conversation-agent",
		"X-Interaction-Type": userInitiated ? "conversation-user" : "conversation-agent",
		"X-Interaction-Id": interactionId,
		"X-Agent-Task-Id": interactionId,
		"X-Initiator": userInitiated ? "user" : "agent",
	};
}

/** Tracks one interaction ID per user prompt, shared by all follow-up tool calls in that turn. */
export function createInteractionTracker(): (startingNew: boolean) => string {
	let current = crypto.randomUUID();
	return (startingNew: boolean) => {
		if (startingNew) current = crypto.randomUUID();
		return current;
	};
}
