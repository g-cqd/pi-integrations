import { mistralConversationsApi, type Model } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadMistralVibeCatalog } from "./catalog.ts";
import { createMistralVibeProvider, PROVIDER_ID } from "./provider.ts";
import { createVibeVersions } from "./versions.ts";

export default function mistralVibe(pi: ExtensionAPI) {
	pi.registerProvider(PROVIDER_ID, createMistralVibeProvider({
		models: loadMistralVibeCatalog(),
		versions: createVibeVersions(),
		streamSimple: (model, context, options) =>
			mistralConversationsApi().streamSimple(model as Model<"mistral-conversations">, context, options),
	}));
}
