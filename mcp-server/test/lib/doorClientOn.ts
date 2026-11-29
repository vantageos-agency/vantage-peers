import type { OAuthContext } from "../../src/auth.js";
import {
	createDoorClient,
	type DoorClient,
	verifiedCallerOf,
} from "../../src/doorCall.js";

/**
 * The door call path (src/doorCall.ts) over a test's raw client stub, built for the
 * caller exactly as server-http.ts and registerTools build it.
 */
export function doorClientOn(
	raw: unknown,
	ctx: OAuthContext | undefined,
): DoorClient {
	return createDoorClient(raw as never, verifiedCallerOf(ctx));
}
