/**
 * In-memory client-secret resolution: verifies the obfuscated bundled secret
 * against Google's token endpoint first (so no local `agy` install is needed),
 * and falls back to scanning an installed `agy` binary only if Google rejects
 * the bundled value with `invalid_client`. Never executes the binary or writes
 * recovered values to disk.
 */
import { decodeBundledSecret } from "./bundled-secret.ts";
import { extractBinaryCandidates } from "./client-secret.ts";
import { CLIENT_ID, TOKEN_URL, REDIRECT_URI } from "./oauth.ts";
import { GO_CLIENT_USER_AGENT } from "./versions.ts";
import { requestText, type HttpOptions } from "../../shared/index.ts";

export function createAutomaticSecretResolver(options: HttpOptions & {
	env: Record<string, string | undefined>;
	bundled?: () => string | undefined;
	candidates?: () => string[];
}) {
	let cached: string | undefined;

	async function probe(candidate: string, signal?: AbortSignal): Promise<"accepted" | "rejected"> {
		signal?.throwIfAborted();
		const { response, text } = await requestText(TOKEN_URL, {
			method: "POST",
			headers: {
				"User-Agent": GO_CLIENT_USER_AGENT,
				"Content-Type": "application/x-www-form-urlencoded",
				"Accept-Encoding": "gzip",
			},
			body: new URLSearchParams({
				client_id: CLIENT_ID, client_secret: candidate,
				grant_type: "authorization_code", code: "not-a-real-code", redirect_uri: REDIRECT_URI,
			}).toString(),
		}, { fetchImpl: options.fetchImpl, signal });
		let error: unknown;
		try { error = JSON.parse(text)?.error; } catch { /* inconclusive */ }
		if (response.status === 400 && error === "invalid_grant") return "accepted";
		// The ERROR CODE is the signal, not the status: Google answers
		// invalid_client with HTTP 401 (verified live) and invalid_grant with 400.
		if (error === "invalid_client") return "rejected";
		throw new Error("Antigravity client-secret discovery could not verify the secret. Try again later or configure AGY_OAUTH_CLIENT_SECRET.");
	}

	return async (signal?: AbortSignal): Promise<string | undefined> => {
		signal?.throwIfAborted();
		if (cached) return cached;

		// When a custom candidate list isn't injected, verify the obfuscated bundled
		// secret first (matching Ask's `AgyClientSecret.resolve`).
		const bundledSource = options.bundled ?? (options.candidates ? undefined : decodeBundledSecret);
		if (bundledSource) {
			const bundled = bundledSource();
			if (bundled && await probe(bundled, signal) === "accepted") {
				cached = bundled;
				return cached;
			}
		}

		const candidates = (options.candidates ?? (() => extractBinaryCandidates(options.env)))();
		// Bound requests even if an unexpected binary contains many matching strings.
		for (const candidate of candidates.slice(0, 128)) {
			if (await probe(candidate, signal) === "accepted") {
				cached = candidate;
				return cached;
			}
		}
		return undefined;
	};
}
