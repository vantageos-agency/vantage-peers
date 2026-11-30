import { defineComponent } from "convex/server";

/**
 * The shared MCP Events component (SEP-3415). Self-contained: its own tables,
 * its own functions. It never resolves identity: the host passes the verified
 * principal and tenant to every call (see src/client.ts).
 */
export default defineComponent("mcpEvents");
