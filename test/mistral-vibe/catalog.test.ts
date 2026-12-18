import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "bun:test";
import { getModels } from "@earendil-works/pi-ai/compat";
import { loadMistralVibeCatalog } from "../../src/domains/mistral-vibe/catalog.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "mistral-vibe-catalog-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const builtIn = getModels("mistral");
const large = builtIn.find(({ id }) => id === "mistral-large-4")!;
const cachePath = () => join(dir, "models-store.json");

function writeCatalog(lastModified: number, models: unknown[]) {
	writeFileSync(cachePath(), JSON.stringify({ mistral: { lastModified, models } }));
}

test("the cached catalog adds models and replaces built-in metadata without duplicates", () => {
	const updatedLarge = { ...large, contextWindow: large.contextWindow + 1 };
	const newModel = { ...large, id: "synthetic-mistral-cached" };
	writeCatalog(Date.UTC(2100, 0, 1), [null, updatedLarge, newModel,
		{ ...newModel, id: "unexpected-endpoint", baseUrl: "https://example.test" }]);
	const catalog = loadMistralVibeCatalog(dir);
	assert.equal(catalog.length, builtIn.length + 1);
	assert.deepEqual(catalog.find(({ id }) => id === large.id), updatedLarge);
	assert.deepEqual(catalog.find(({ id }) => id === newModel.id), newModel);
});

test("a missing, unreadable or stale cache leaves the built-in catalog intact", () => {
	assert.deepEqual(loadMistralVibeCatalog(dir), builtIn);
	writeFileSync(cachePath(), "{invalid JSON");
	assert.deepEqual(loadMistralVibeCatalog(dir), builtIn);
	writeCatalog(1, [{ ...large, id: "stale-only" }]);
	assert.deepEqual(loadMistralVibeCatalog(dir), builtIn);
});
