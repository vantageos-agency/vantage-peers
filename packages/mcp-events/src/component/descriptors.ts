import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { refuse } from "./errors";
import { visibleTo } from "./lib/registry";
import { deliveryMode } from "./schema";

export const descriptorShape = v.object({
	name: v.string(),
	description: v.string(),
	descriptionI18n: v.optional(v.record(v.string(), v.string())),
	delivery: v.array(deliveryMode),
	inputSchemaJson: v.string(),
	payloadSchemaJson: v.string(),
	replay: v.boolean(),
});

function requireJsonObject(text: string, field: string): void {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		refuse("InvalidParams", `${field} is not valid JSON`);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		refuse("InvalidParams", `${field} must be a JSON object`);
	}
}

/** Register or replace an event descriptor. Host-side configuration (R06). */
export const upsertDescriptor = mutation({
	args: {
		name: v.string(),
		description: v.string(),
		descriptionI18n: v.optional(v.record(v.string(), v.string())),
		delivery: v.array(deliveryMode),
		inputSchemaJson: v.string(),
		payloadSchemaJson: v.string(),
		replay: v.boolean(),
		hostVisibility: v.array(v.string()),
	},
	returns: v.object({ created: v.boolean() }),
	handler: async (ctx, args) => {
		if (args.name.trim() === "") {
			refuse("InvalidParams", "name must not be empty");
		}
		if (args.delivery.length === 0) {
			refuse("InvalidParams", "delivery must name at least one mode");
		}
		if (new Set(args.delivery).size !== args.delivery.length) {
			refuse("InvalidParams", "delivery modes must be distinct");
		}
		requireJsonObject(args.inputSchemaJson, "inputSchemaJson");
		requireJsonObject(args.payloadSchemaJson, "payloadSchemaJson");
		const existing = await ctx.db
			.query("eventDescriptors")
			.withIndex("by_name", (q) => q.eq("name", args.name))
			.first();
		const doc = { ...args, updatedAt: Date.now() };
		if (existing === null) {
			await ctx.db.insert("eventDescriptors", doc);
			return { created: true };
		}
		await ctx.db.replace(existing._id, doc);
		return { created: false };
	},
});

/**
 * `events/list` (R07): paginated, by name. A host class sees only the
 * descriptors visible to it; the filter runs on each page, so a page may be
 * shorter than numItems while isDone is false (same as tools/list paging).
 */
export const listEvents = query({
	args: {
		paginationOpts: paginationOptsValidator,
		hostClass: v.optional(v.string()),
	},
	returns: v.object({
		page: v.array(descriptorShape),
		isDone: v.boolean(),
		continueCursor: v.string(),
		splitCursor: v.optional(v.union(v.string(), v.null())),
		pageStatus: v.optional(
			v.union(
				v.literal("SplitRecommended"),
				v.literal("SplitRequired"),
				v.null(),
			),
		),
	}),
	handler: async (ctx, args) => {
		const result = await ctx.db
			.query("eventDescriptors")
			.withIndex("by_name")
			.paginate(args.paginationOpts);
		return {
			...result,
			page: result.page
				.filter((d) => visibleTo(d, args.hostClass))
				.map((d) => ({
					name: d.name,
					description: d.description,
					...(d.descriptionI18n === undefined
						? {}
						: { descriptionI18n: d.descriptionI18n }),
					delivery: d.delivery,
					inputSchemaJson: d.inputSchemaJson,
					payloadSchemaJson: d.payloadSchemaJson,
					replay: d.replay,
				})),
		};
	},
});
