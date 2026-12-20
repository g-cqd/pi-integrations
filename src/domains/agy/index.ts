import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAgyProvider, PROVIDER_ID } from "./provider.ts";
import { createAgyVersions } from "./versions.ts";

export default function agy(pi: ExtensionAPI) {
	pi.registerProvider(PROVIDER_ID, createAgyProvider({
		env: process.env,
		versions: createAgyVersions(),
		writesAcl: true,
	}));
}
