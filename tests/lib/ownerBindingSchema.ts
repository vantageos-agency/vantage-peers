import { z } from "zod";
import { getGithubOwnerBindingsServedOutputSchema } from "../../mcp-server/src/outputSchemas";

/**
 * TEST FIXTURE ONLY. The get_github_owner_bindings output schema: "current" is
 * this tree's; "running" is the one of the MCP in production before the
 * token-proven bindings, which requires `installationId` on every item.
 */
export function getZodOutputSchema(which: "running" | "current") {
	const current = getGithubOwnerBindingsServedOutputSchema;
	if (which === "current") return current;
	const item = current.shape.bindings.element;
	return current.extend({
		bindings: z.array(item.extend({ installationId: z.number() })),
	});
}
