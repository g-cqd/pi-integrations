/**
 * Vibe request attribution, replicated from Mistral's public Vibe source
 * (mistral-vibe 3.2.1: `vibe/app_server/_completion_attribution.py`,
 * `vibe/core/telemetry/build_metadata.py`, `vibe/core/telemetry/types.py`).
 *
 * Completion bodies carry the Vibe CLI's `metadata` (`call_source: vibe_code`,
 * `host_kind: local`, `call_type`, `session_id`, `version`, etc.) so usage is
 * attributed to the Vibe subscription quota rather than La Plateforme API pool.
 *
 * Security note: OS version detection uses `execFileSync` with the fixed
 * absolute path `/usr/bin/sw_vers` and an empty environment (never a shell or
 * PATH lookup).
 */
import { execFileSync } from "node:child_process";
import { isPlainVersion } from "../../shared/index.ts";
import { KNOWN_VIBE_VERSION } from "./versions.ts";

export type VibeCallType = "main_call" | "secondary_call";

/** The Vibe client version this domain presents by default. */
export const VIBE_VERSION = KNOWN_VIBE_VERSION;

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
 * `secondary_call`. Trailing system messages are ignored so injected reminders
 * do not misclassify a fresh user turn.
 */
export function vibeCallType(messages: readonly unknown[]): VibeCallType {
	for (let i = messages.length - 1; i >= 0; i--) {
		const role = (messages[i] as { role?: string } | undefined)?.role;
		if (role === "system") continue;
		return role === "user" ? "main_call" : "secondary_call";
	}
	return "secondary_call";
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

/** The OS product version, like the CLI's `get_platform_version()`; cached, shell-free, never throws. */
export function osVersion(): string | undefined {
	if (osVersionProbed) return cachedOsVersion;
	osVersionProbed = true;
	if (process.platform === "darwin") {
		try {
			const out = execFileSync("/usr/bin/sw_vers", ["-productVersion"], {
				encoding: "utf-8",
				timeout: 2000,
				env: {},
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
			cachedOsVersion = /^[0-9.]{1,32}$/.test(out) ? out : undefined;
		} catch {
			cachedOsVersion = undefined;
		}
	}
	return cachedOsVersion;
}

export interface VibeRequestMetadataArgs {
	/** Pi's session id; falls back to provider-level fallback or fresh uuid when absent. */
	sessionId?: string;
	callType: VibeCallType;
	version?: string;
	env?: Record<string, string | undefined>;
	osVersion?: () => string | undefined;
}

/** One completion's Vibe attribution, shaped as the request body's `metadata`. */
export function vibeRequestMetadata(args: VibeRequestMetadataArgs): Record<string, string> {
	const version = isPlainVersion(args.version) ? args.version : VIBE_VERSION;
	const metadata: Record<string, string> = {
		os: OS_IDS[process.platform] ?? process.platform,
		arch: ARCH_IDS[process.arch] ?? process.arch,
		version,
		session_id: args.sessionId ?? crypto.randomUUID(),
		call_type: args.callType,
		call_source: "vibe_code",
		host_kind: "local",
		agent_entrypoint: "cli",
		client_name: "vibe_client",
		client_version: version,
		terminal_emulator: terminalEmulator(args.env ?? process.env),
	};
	const ver = (args.osVersion ?? osVersion)();
	if (ver) metadata.os_version = ver;
	return metadata;
}

/**
 * Merge one Vibe attribution into a request payload. Attribution keys win over
 * existing `metadata`; non-object payloads pass through untouched.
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
	/** `never` parameters accept any caller hook's signature (contravariance). */
	onPayload?: (payload: never, model: never) => unknown | undefined | Promise<unknown | undefined>;
}

/**
 * Wire Vibe attribution into `options.onPayload` while preserving a caller's
 * own hook: the caller sees the attributed payload, and any replacement is
 * re-attributed so no path drops the Vibe quota metadata.
 */
export function withVibeAttribution<T extends AttributionOptions>(
	options: T,
	messages: readonly unknown[],
	extra: { fallbackSessionId?: string; resolveVersion?: () => Promise<string> } = {},
): T & { onPayload: (payload: unknown, model: unknown) => Promise<unknown> } {
	const callType = vibeCallType(messages);
	const sessionId = options.sessionId ?? extra.fallbackSessionId;
	const inner = options.onPayload;
	return {
		...options,
		onPayload: async (payload: unknown, model: unknown) => {
			const version = extra.resolveVersion ? await extra.resolveVersion() : VIBE_VERSION;
			const metadata = vibeRequestMetadata({ sessionId, callType, version });
			const attributed = injectVibeMetadata(payload, metadata);
			const replaced = inner ? await inner(attributed as never, model as never) : undefined;
			return replaced === undefined ? attributed : injectVibeMetadata(replaced, metadata);
		},
	};
}
