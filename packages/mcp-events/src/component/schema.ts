import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const deliveryMode = v.union(
	v.literal("poll"),
	v.literal("push"),
	v.literal("webhook"),
);

export const webhookIdMode = v.union(v.literal("message"), v.literal("eventId"));

/** The six categories a delivery failure may be reported as (R54). */
export const failureCategory = v.union(
	v.literal("connection_refused"),
	v.literal("timeout"),
	v.literal("tls_error"),
	v.literal("http_4xx"),
	v.literal("http_5xx"),
	v.literal("challenge_failed"),
);

export const outboxStatus = v.union(
	v.literal("pending"),
	v.literal("delivering"),
	v.literal("delivered"),
	v.literal("failed"),
	v.literal("gone"),
	v.literal("cancelled"),
);

export default defineSchema({
	// Event descriptors as DATA (R06-R08). JSON Schemas are stored as JSON text:
	// they carry keys Convex field names forbid (`$schema`, `$ref`).
	eventDescriptors: defineTable({
		name: v.string(),
		description: v.string(),
		descriptionI18n: v.optional(v.record(v.string(), v.string())),
		delivery: v.array(deliveryMode),
		inputSchemaJson: v.string(),
		payloadSchemaJson: v.string(),
		replay: v.boolean(),
		hostVisibility: v.array(v.string()),
		updatedAt: v.number(),
	}).index("by_name", ["name"]),

	// Host profiles as DATA (X28, D04, D06).
	hostProfiles: defineTable({
		hostClass: v.string(),
		webhookIdMode,
		controlEnvelopes: v.boolean(),
		errorCodeSet: v.string(),
		updatedAt: v.number(),
	}).index("by_hostClass", ["hostClass"]),

	// Key (principal, url, eventName, argumentsKey) -> derived subscriptionId.
	subscriptions: defineTable({
		subscriptionId: v.string(),
		principal: v.string(),
		tenant: v.string(),
		hostClass: v.optional(v.string()),
		url: v.string(),
		eventName: v.string(),
		argumentsKey: v.string(),
		// Readable by the sender only (internal function); never returned by a read.
		secret: v.string(),
		previousSecret: v.optional(v.string()),
		previousSecretExpiresAt: v.optional(v.number()),
		active: v.boolean(),
		refreshBefore: v.number(),
		createdAt: v.number(),
		updatedAt: v.number(),
		// Delivery state (slice 2). `lastError`: a category, or null once a later
		// delivery succeeded; undefined = never written (read the outbox instead).
		lastError: v.optional(v.union(failureCategory, v.null())),
		// Suspension after a sustained failure rate over a sample (X15).
		suspendedAt: v.optional(v.number()),
		// Bounded ring of recent attempt outcomes (true = failed).
		recentOutcomes: v.optional(v.array(v.boolean())),
		// A control `gap` envelope is owed before the next event (D06, X16).
		gapPending: v.optional(v.boolean()),
		endedReason: v.optional(v.union(v.literal("revoked"), v.literal("gone"))),
	})
		.index("by_subscriptionId", ["subscriptionId"])
		.index("by_principal_and_active_and_refreshBefore", [
			"principal",
			"active",
			"refreshBefore",
		])
		.index("by_tenant_and_eventName_and_active", [
			"tenant",
			"eventName",
			"active",
		]),

	// Replay log, written only for descriptors with replay: true (poll source).
	eventLog: defineTable({
		tenant: v.string(),
		eventName: v.string(),
		seq: v.number(),
		eventId: v.string(),
		scopeArgsJson: v.string(),
		dataJson: v.string(),
		timestamp: v.number(),
	}).index("by_tenant_and_eventName_and_seq", ["tenant", "eventName", "seq"]),

	// One row per (event, subscription) delivery (R15).
	outbox: defineTable({
		subscription: v.id("subscriptions"),
		subscriptionId: v.string(),
		principal: v.string(),
		tenant: v.string(),
		eventName: v.string(),
		eventId: v.string(),
		webhookId: v.string(),
		timestamp: v.number(),
		dataJson: v.string(),
		sizeBytes: v.number(),
		status: outboxStatus,
		attempts: v.number(),
		nextAttemptAt: v.number(),
		lastError: v.optional(failureCategory),
		deliveredAt: v.optional(v.number()),
		createdAt: v.number(),
	})
		.index("by_subscription_and_status", ["subscription", "status"])
		.index("by_status_and_nextAttemptAt", ["status", "nextAttemptAt"]),

	// Endpoint verification cache, one row per (principal, url) (R59-R62, X11).
	// Only the SHA-256 of an open challenge is stored, never the challenge.
	verifications: defineTable({
		principal: v.string(),
		tenant: v.string(),
		url: v.string(),
		status: v.union(v.literal("pending"), v.literal("verified")),
		challengeHash: v.optional(v.string()),
		challengeExpiresAt: v.optional(v.number()),
		verifiedAt: v.optional(v.number()),
		updatedAt: v.number(),
	}).index("by_principal_and_url", ["principal", "url"]),

	// Host-level configuration, a single row keyed "host" (X17).
	hostConfig: defineTable({
		key: v.literal("host"),
		authorizeHandle: v.optional(v.string()),
		// Function handle of the host's Node sender action; the scheduler wakes it.
		senderHandle: v.optional(v.string()),
		deliveryEnabled: v.boolean(),
		updatedAt: v.number(),
	}).index("by_key", ["key"]),

	// The one scheduled delivery run, if any (single-flight loop).
	deliveryLoop: defineTable({
		key: v.literal("loop"),
		runAt: v.number(),
	}).index("by_key", ["key"]),
});
