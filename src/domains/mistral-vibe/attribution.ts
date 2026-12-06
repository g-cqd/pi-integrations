/**
 * Vibe request attribution, replicated from Mistral's public Vibe source
 * (mistral-vibe 3.2.1: `vibe/app_server/_completion_attribution.py`,
 * `vibe/core/telemetry/build_metadata.py`, `vibe/core/telemetry/types.py`).
 *
 * A Vibe CLI completion rides the request body's `metadata` field: the same
 * session identity as the client events for that session, so the request's
 * quota row lands in the Vibe request marts — the "included vibe usage" of a
 * Vibe subscription. Without it the request marts skip the row, and the
 * request is billed as plain La Plateforme API usage instead.
 *
 * Fields mirror `TelemetryRequestMetadata` serialized with `exclude_none`:
 * `call_source: "vibe_code"` and `host_kind: "local"` are the fixed
 * discriminator defaults; `call_type` marks the first completion of a user
 * turn `main_call` and every follow-up (tool iterations, compaction)
 * `secondary_call`; `terminal_emulator` uses the Vibe client's own taxonomy.
 */
import { execSync } from "node:child_process";

export type VibeCallType = "main_call" | "secondary_call";

/** The Vibe client version this domain presents, the same as its User-Agent. */
export const VIBE_VERSION = "3.2.1";

const OS_IDS: Record<string, string> = { darwin: "darwin", win32: "windows", linux: "linux" };
const ARCH_IDS: Record<string, string> = { arm64: "arm64", x64: "x86_64", ia32: "i386" };
const TERMINAL_EMULATORS: Record<string, string> = {
	ghostty: "ghostty",
	"iTerm.app": "iterm2",
	iTerm2: "iterm2",
	Apple_Terminal: "apple_terminal",
	vscode: "vscode",
	VSCode: "vscode",
	Cursor: "cursor",
	WezTerm: "wezterm",
	alacritty: "alacritty",
	kitty: "kitty",
	hyper: "hyper",
};

/**
 * The completion's place in a turn: the CLI marks the first LLM call of a user
 * turn `main_call` and every follow-up — tool-driven iterations, compaction —
 * `secondary_call`. A transcript that ends on a user message starts a turn;
 * anything else (tool results, a replayed tail) is a follow-up.
 */
export function vibeCallType(messages: readonly unknown[]): VibeCallType {
	const last = messages[messages.length - 1] as { role?: string } | undefined;
	return last?.role === "user" ? "main_call" : "secondary_call";
}

/** The terminal emulator in the Vibe client's taxonomy; `unknown` when unrecognized. */
export function terminalEmulator(env: Record<string, string | undefined>): string {
	const program = env.TERM_PROGRAM;
	if (typeof program === "string") {
		const mapped = TERMINAL_EMULATORS[program] ??
			(program.toLowerCase().startsWith("jetbrains") ? "jetbrains" : undefined);
		if (mapped) return mapped;
	}
	if (env.WT_SESSION) return "windows_terminal";
	return "unknown";
}

let cachedOsVersion: string | undefined;
let osVersionProbed = false;

/** The OS product version, like the CLI's `get_platform_version()`; cached, never throws. */
export function osVersion(): string | undefined {
	if (osVersionProbed) return cachedOsVersion;
	osVersionProbed = true;
	if (process.platform === "darwin") {
		try {
			cachedOsVersion = execSync("sw_vers -productVersion", { encoding: "utf-8", timeout: 5000 }).trim() || undefined;
		} catch {
			cachedOsVersion = undefined;
		}
	}
	return cachedOsVersion;
}

export interface VibeRequestMetadataArgs {
	/** Pi's session id; a fresh uuid when the call carries none (utility calls). */
	sessionId?: string;
	callType: VibeCallType;
	env?: Record<string, string | undefined>;
	osVersion?: () => string | undefined;
}

/** One completion's Vibe attribution, shaped as the request body's `metadata`. */
export function vibeRequestMetadata(args: VibeRequestMetadataArgs): Record<string, string> {
	const metadata: Record<string, string> = {
		os: OS_IDS[process.platform] ?? process.platform,
		arch: ARCH_IDS[process.arch] ?? process.arch,
		version: VIBE_VERSION,
		session_id: args.sessionId ?? crypto.randomUUID(),
		call_type: args.callType,
		call_source: "vibe_code",
		host_kind: "local",
		agent_entrypoint: "cli",
		client_name: "vibe_client",
		client_version: VIBE_VERSION,
		terminal_emulator: terminalEmulator(args.env ?? process.env),
	};
	const version = (args.osVersion ?? osVersion)();
	if (version) metadata.os_version = version;
	return metadata;
}

/**
 * Merge one Vibe attribution into a request payload. The attribution keys win
 * over a payload's existing `metadata`, and a non-object payload (or one the
 * API sends as-is) passes through untouched.
 */
export function injectVibeMetadata<T>(payload: T, metadata: Record<string, string>): T {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
	const existing = (payload as { metadata?: unknown }).metadata;
	const base = existing && typeof existing === "object" && !Array.isArray(existing)
		? existing as Record<string, unknown>
		: {};
	return { ...(payload as object), metadata: { ...base, ...metadata } } as T;
}

interface AttributionOptions {
	sessionId?: string;
	/** ``never`` parameters accept any caller hook's signature (contravariance). */
	onPayload?: (payload: never, model: never) => unknown | undefined | Promise<unknown | undefined>;
}

/**
 * One request's options with the Vibe attribution wired in: `onPayload` rides
 * the attribution on the outgoing body while still honouring a caller-supplied
 * hook — the caller sees the attributed payload, and its replacement (when it
 * returns one) is re-attributed so no path loses the metadata.
 */
export function withVibeAttribution<T extends AttributionOptions>(
	options: T,
	messages: readonly unknown[],
): T & { onPayload: (payload: unknown, model: unknown) => Promise<unknown> } {
	const metadata = vibeRequestMetadata({ sessionId: options.sessionId, callType: vibeCallType(messages) });
	const inner = options.onPayload;
	return {
		...options,
		onPayload: async (payload: unknown, model: unknown) => {
			const attributed = injectVibeMetadata(payload, metadata);
			const replaced = inner ? await inner(attributed as never, model as never) : undefined;
			return replaced === undefined ? attributed : injectVibeMetadata(replaced, metadata);
		},
	};
}
