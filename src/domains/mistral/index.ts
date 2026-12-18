import { mistralConversationsApi, type Model } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createMistralProvider, PROVIDER_ID } from "./provider.ts";

export default function mistral(pi: ExtensionAPI) {
	pi.registerProvider(PROVIDER_ID, createMistralProvider({
		streamSimple: (model, context, options) =>
			mistralConversationsApi().streamSimple(model as Model<"mistral-conversations">, context, options),
	}));
}
