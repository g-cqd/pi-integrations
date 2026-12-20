/**
 * Converts a neutral JSON Schema into Cloud Code's Gemini OpenAPI `Schema`
 * (`parameters`), mirroring Ask's `AgyToolSchema`.
 *
 * Uppercases `type` tokens (`OBJECT`, `STRING`, `INTEGER`, `NUMBER`, `BOOLEAN`,
 * `ARRAY`), resolves local `#/$defs/` and `#/definitions/` `$ref` targets,
 * converts `oneOf` and multi-type unions to `anyOf`, maps nullable unions to
 * `nullable: true`, maps string `const` to a single-element `enum`, strips
 * unsupported JSON Schema keywords, and bounds recursion depth at 32.
 */
const MAX_DEPTH = 32;

const GEMINI_TYPES: Record<string, string> = {
	object: "OBJECT",
	string: "STRING",
	integer: "INTEGER",
	number: "NUMBER",
	boolean: "BOOLEAN",
	array: "ARRAY",
};

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function resolveRef(ref: string, root: JsonObject): JsonObject | undefined {
	for (const [prefix, containerKey] of [["#/$defs/", "$defs"], ["#/definitions/", "definitions"]] as const) {
		if (!ref.startsWith(prefix)) continue;
		const key = ref.slice(prefix.length);
		const container = root[containerKey];
		if (!isPlainObject(container)) return undefined;
		const target = container[key];
		if (isPlainObject(target)) return target;
	}
	return undefined;
}

function extractTypes(node: JsonObject): { types: string[]; nullable?: boolean } {
	if (typeof node.type === "string") {
		const mapped = GEMINI_TYPES[node.type.toLowerCase()];
		return { types: mapped ? [mapped] : [] };
	}
	if (Array.isArray(node.type)) {
		const strings = node.type.filter((item): item is string => typeof item === "string");
		const isNull = strings.some((s) => s.toLowerCase() === "null");
		const types: string[] = [];
		for (const raw of strings) {
			if (raw.toLowerCase() === "null") continue;
			const mapped = GEMINI_TYPES[raw.toLowerCase()];
			if (mapped && !types.includes(mapped)) types.push(mapped);
		}
		return { types, ...(isNull ? { nullable: true } : {}) };
	}
	return { types: [] };
}

function inferredType(node: JsonObject): string | undefined {
	if (isPlainObject(node.properties)) return "OBJECT";
	if (isPlainObject(node.items)) return "ARRAY";
	if (typeof node.const === "string") return "STRING";
	if (Array.isArray(node.enum) && node.enum.some((v) => typeof v === "string")) return "STRING";
	return undefined;
}

function convertNode(node: unknown, root: JsonObject, isRoot: boolean, depth: number): JsonObject {
	if (depth >= MAX_DEPTH || !isPlainObject(node)) return { type: "OBJECT" };
	if (typeof node.$ref === "string") {
		const resolved = resolveRef(node.$ref, root);
		if (resolved) return convertNode(resolved, root, isRoot, depth + 1);
	}
	const { types, nullable: unionNullable } = extractTypes(node);
	const nullable = typeof node.nullable === "boolean" ? node.nullable : unionNullable;
	if (types.length > 1) {
		const out: JsonObject = {};
		if (typeof node.description === "string") out.description = node.description;
		if (nullable === true) out.nullable = true;
		out.anyOf = types.map((kind) => ({ type: kind }));
		return out;
	}
	const effectiveType = types[0] ?? (isRoot ? "OBJECT" : inferredType(node));
	const out: JsonObject = {};
	if (effectiveType) out.type = effectiveType;
	if (typeof node.description === "string") out.description = node.description;
	if (nullable === true) out.nullable = true;
	if (typeof node.format === "string") out.format = node.format;

	if (Array.isArray(node.enum)) {
		const vals = node.enum.filter((v): v is string => typeof v === "string");
		if (vals.length > 0) out.enum = vals;
	} else if (typeof node.const === "string") {
		out.enum = [node.const];
	}

	if (typeof node.minimum === "number" && Number.isFinite(node.minimum)) out.minimum = node.minimum;
	if (typeof node.maximum === "number" && Number.isFinite(node.maximum)) out.maximum = node.maximum;
	if (typeof node.minItems === "number" && Number.isInteger(node.minItems)) out.minItems = node.minItems;
	if (typeof node.maxItems === "number" && Number.isInteger(node.maxItems)) out.maxItems = node.maxItems;

	if (isPlainObject(node.properties)) {
		const props: JsonObject = {};
		for (const key of Object.keys(node.properties).sort()) {
			props[key] = convertNode(node.properties[key], root, false, depth + 1);
		}
		out.properties = props;
	}
	if (Array.isArray(node.required)) {
		const req = node.required.filter((v): v is string => typeof v === "string");
		if (req.length > 0) out.required = req;
	}
	if (isPlainObject(node.items)) {
		out.items = convertNode(node.items, root, false, depth + 1);
	}
	const branches = [
		...(Array.isArray(node.anyOf) ? node.anyOf : []),
		...(Array.isArray(node.oneOf) ? node.oneOf : []),
	].filter(isPlainObject);
	if (branches.length > 0) {
		out.anyOf = branches.map((branch) => convertNode(branch, root, false, depth + 1));
	}
	return out;
}

/** Convert a tool's JSON Schema to Cloud Code's Gemini `parameters` object. */
export function toGeminiToolParameters(schema: unknown): JsonObject {
	if (!isPlainObject(schema)) return { type: "OBJECT" };
	return convertNode(schema, schema, true, 0);
}
