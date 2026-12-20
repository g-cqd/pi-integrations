/**
 * Obfuscated Antigravity Desktop OAuth client secret decoded at runtime using
 * the exact same two-pass SplitMix64 Fisher-Yates + XOR stream codec as Ask's
 * `ObfuscationRuntime` (`SI.v`).
 *
 * Refreshed by `scripts/update-agy-secret.ts` from the latest SHA-256-verified
 * `antigravity-cli` archive and confirmed against Google's token endpoint.
 * Plaintext is never stored in source control, logs, or error messages.
 */
const MASK64 = 0xffff_ffff_ffff_ffffn;
const SHUFFLE_MASK = 0xa5a5_a5a5_a5a5_a5a5n;
const STREAM_MASK = 0x5a5a_5a5a_5a5a_5a5an;

function splitmix64Next(state: bigint): [bigint, bigint] {
	const next = (state + 0x9e37_79b9_7f4a_7c15n) & MASK64;
	let z = next;
	z = ((z ^ (z >> 30n)) * 0xbf58_476d_1ce4_e5b9n) & MASK64;
	z = ((z ^ (z >> 27n)) * 0x94d0_49bb_1331_11ebn) & MASK64;
	return [next, (z ^ (z >> 31n)) & MASK64];
}

function permutationFor(length: number, key: bigint): number[] {
	let state = (key ^ SHUFFLE_MASK) & MASK64;
	const perm = Array.from({ length }, (_, i) => i);
	for (let i = length - 1; i > 0; i--) {
		let value: bigint;
		[state, value] = splitmix64Next(state);
		const j = Number(value % BigInt(i + 1));
		const tmp = perm[i]!;
		perm[i] = perm[j]!;
		perm[j] = tmp;
	}
	return perm;
}

export function encodePass(data: Uint8Array, key: bigint): Uint8Array {
	const n = data.length;
	if (n === 0) return new Uint8Array(0);
	const perm = permutationFor(n, key);
	let streamState = (key ^ STREAM_MASK) & MASK64;
	const out = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		let value: bigint;
		[streamState, value] = splitmix64Next(streamState);
		out[i] = data[perm[i]!]! ^ Number(value & 0xffn);
	}
	return out;
}

export function decodePass(data: Uint8Array, key: bigint): Uint8Array {
	const n = data.length;
	if (n === 0) return new Uint8Array(0);
	const perm = permutationFor(n, key);
	let streamState = (key ^ STREAM_MASK) & MASK64;
	const out = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		let value: bigint;
		[streamState, value] = splitmix64Next(streamState);
		out[perm[i]!] = data[i]! ^ Number(value & 0xffn);
	}
	return out;
}

export function encodeLayered(plaintext: Uint8Array, keys: readonly bigint[]): Uint8Array {
	let result = plaintext;
	for (const key of keys) result = encodePass(result, key);
	return result;
}

export function decodeLayered(payload: Uint8Array, keys: readonly bigint[]): Uint8Array {
	let result = payload;
	for (let i = keys.length - 1; i >= 0; i--) result = decodePass(result, keys[i]!);
	return result;
}

/** `antigravity-cli` version from which the bundled payload was extracted and verified. */
export const BUNDLED_SECRET_SOURCE_VERSION = "1.6.1";

const PAYLOAD = new Uint8Array([
	0x45, 0x12, 0xc2, 0x3d, 0x9a, 0xf4, 0xb8, 0xb2, 0x07, 0x56, 0x3f, 0x24,
	0x40, 0x79, 0xbf, 0x9e, 0x0b, 0x86, 0xef, 0x56, 0x15, 0x35, 0xeb, 0xb6,
	0xa6, 0x0c, 0x9e, 0x6d, 0xea, 0xe7, 0x1c, 0x8f, 0x4d, 0xc5, 0x0d,
]);

const KEYS: readonly bigint[] = [0x752b_f63b_0744_3915n, 0x1037_1f14_388a_7bb0n];

/** Decodes the bundled Antigravity Desktop OAuth client secret in memory. */
export function decodeBundledSecret(): string {
	return new TextDecoder("utf-8", { fatal: true }).decode(decodeLayered(PAYLOAD, KEYS));
}
