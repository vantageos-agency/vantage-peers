import type { QueryCtx } from "../_generated/server";
import { DEFAULT_ERROR_CODE_SET } from "../errors";

export type DescriptorRow = NonNullable<
	Awaited<ReturnType<typeof getDescriptor>>
>;

export async function getDescriptor(ctx: Pick<QueryCtx, "db">, name: string) {
	return await ctx.db
		.query("eventDescriptors")
		.withIndex("by_name", (q) => q.eq("name", name))
		.first();
}

/** Visible to a host class when the descriptor names no classes, or names it. */
export function visibleTo(
	descriptor: { hostVisibility: string[] },
	hostClass: string | undefined,
): boolean {
	return (
		descriptor.hostVisibility.length === 0 ||
		(hostClass !== undefined && descriptor.hostVisibility.includes(hostClass))
	);
}

export type ResolvedProfile = {
	hostClass: string;
	webhookIdMode: "message" | "eventId";
	controlEnvelopes: boolean;
	errorCodeSet: string;
	source: "row" | "fallback";
};

/** The spec's own default, used only when no profile row exists at all. */
const FALLBACK: ResolvedProfile = {
	hostClass: "default",
	webhookIdMode: "message",
	controlEnvelopes: true,
	errorCodeSet: DEFAULT_ERROR_CODE_SET,
	source: "fallback",
};

/** Row for the host class, else the "default" row, else the spec default. */
export async function resolveProfile(
	ctx: Pick<QueryCtx, "db">,
	hostClass: string | undefined,
): Promise<ResolvedProfile> {
	for (const key of hostClass === undefined ? ["default"] : [hostClass, "default"]) {
		const row = await ctx.db
			.query("hostProfiles")
			.withIndex("by_hostClass", (q) => q.eq("hostClass", key))
			.first();
		if (row !== null) {
			return {
				hostClass: row.hostClass,
				webhookIdMode: row.webhookIdMode,
				controlEnvelopes: row.controlEnvelopes,
				errorCodeSet: row.errorCodeSet,
				source: "row",
			};
		}
	}
	return FALLBACK;
}

