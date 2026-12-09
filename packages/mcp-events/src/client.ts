/**
 * Typed host-side client for the `mcpEvents` component.
 *
 * The host owns identity. Every method takes the VERIFIED principal and tenant
 * from the caller (its ctx.auth identity, or its verified actor); the
 * component never resolves them, and nothing here defaults them.
 *
 * authorize: Convex components cannot call host functions directly (only via a
 * function handle, which a component may call from a mutation or action, not
 * from a query). So the decision stays in host code: the host supplies
 * `authorize(ctx, request)` once, in the constructor; the client runs it in the
 * host's own function, then passes the resulting `authorized: boolean` to the
 * component, which refuses with Forbidden when it is false. A component-driven
 * recheck (slice 2) will need a persisted function handle and is not built here.
 */
import type {
	FunctionReference,
	GenericActionCtx,
	GenericMutationCtx,
	GenericQueryCtx,
	GenericDataModel,
	PaginationOptions,
	PaginationResult,
} from "convex/server";
import type { Infer, ObjectType } from "convex/values";
import type { descriptorShape } from "./component/descriptors";
import type { emitReturns } from "./component/emit";
import type { limitsValidator } from "./component/lib/limits";
import type { pollReturns } from "./component/poll";
import type {
	subscribeReturns,
	unsubscribeArgs,
} from "./component/subscriptions";

export type McpEventsLimits = Infer<typeof limitsValidator>;
export type EventDescriptor = Infer<typeof descriptorShape>;
export type EmitResult = Infer<typeof emitReturns>;
export type SubscribeResult = Infer<typeof subscribeReturns>;

type Ref<
	Kind extends "query" | "mutation",
	Args extends Record<string, unknown>,
	Ret,
> = FunctionReference<Kind, "internal", Args, Ret>;

type KeyArgs = ObjectType<typeof unsubscribeArgs>;

/** Loosely typed on purpose: the sender port (`sender/port.ts`) owns these shapes. */
type SenderMutation = FunctionReference<"mutation", "internal">;
type SenderQuery = FunctionReference<"query", "internal">;

/** Arguments and result of the host's endpoint-verification action. */
export type VerifyEndpointArgs = {
	principal: string;
	tenant: string;
	url: string;
	secret: string;
	previousSecret?: string;
};
export type VerifyEndpointRef = FunctionReference<
	"action",
	"internal",
	VerifyEndpointArgs,
	{ verified: true }
>;

/** The component's references, as a host gets them from `components.mcpEvents`. */
export type McpEventsComponent = {
	descriptors: {
		listEvents: Ref<
			"query",
			{
				paginationOpts: PaginationOptions;
				hostClass?: string;
			},
			PaginationResult<EventDescriptor>
		>;
	};
	subscriptions: {
		subscribe: Ref<
			"mutation",
			{
				principal: string;
				tenant: string;
				authorized: boolean;
				hostClass?: string;
				url: string;
				eventName: string;
				argumentsJson: string;
				secret: string;
				ttlMs?: number | null;
				limits?: McpEventsLimits;
			},
			SubscribeResult
		>;
		unsubscribe: Ref<"mutation", KeyArgs, { removed: boolean }>;
		getSubscription: Ref<
			"query",
			KeyArgs,
			{
				id: string;
				eventName: string;
				url: string;
				argumentsJson: string;
				hostClass: string | null;
				active: boolean;
				refreshBefore: number;
				createdAt: number;
				updatedAt: number;
			} | null
		>;
		deliveryStatus: Ref<
			"query",
			KeyArgs & { nowMs: number },
			{
				active: boolean;
				pending: number;
				lastDeliveryAt: number | null;
				lastError: string | null;
				throttled: boolean;
				retryAfterMs: number | null;
			} | null
		>;
		signingSecrets: SenderQuery;
	};
	emit: {
		emit: Ref<
			"mutation",
			{
				tenant: string;
				eventName: string;
				upstreamId: string;
				dataJson: string;
				scopeArgsJson: string;
				occurredAtMs?: number;
				limits?: McpEventsLimits;
			},
			EmitResult
		>;
	};
	config: {
		registerAuthorize: Ref<"mutation", { handle: string }, null>;
		registerSender: Ref<"mutation", { handle: string }, null>;
		enableDelivery: Ref<"mutation", Record<string, never>, null>;
		getAuthorizeHandle: Ref<"query", Record<string, never>, string | null>;
	},
	/**
	 * What the host's Node sender calls (the component cannot run Node). These are
	 * component functions: reachable from the parent app only, never from a client.
	 */
	delivery: {
		claim: SenderMutation;
		complete: SenderMutation;
		endSubscription: SenderMutation;
		clearGap: SenderMutation;
		scheduleNext: SenderMutation;
	},
	verification: {
		begin: SenderMutation;
		complete: SenderMutation;
		isVerified: SenderQuery;
	},
	poll: {
		poll: Ref<
			"query",
			{
				principal: string;
				tenant: string;
				authorized: boolean;
				hostClass?: string;
				eventName: string;
				argumentsJson: string;
				cursor?: string | null;
				maxEvents?: number;
				maxAgeMs?: number;
				nowMs: number;
				limits?: McpEventsLimits;
			},
			Infer<typeof pollReturns>
		>;
	};
};

type JsonObject = Record<string, unknown>;

/** What the host is asked to decide: may this principal use this event + arguments? */
export type AuthorizeRequest = {
	principal: string;
	tenant: string;
	eventName: string;
	arguments: JsonObject;
};

export type McpEventsOptions<Ctx> = {
	/** The host's decision. Required: there is no default that allows. */
	authorize: (ctx: Ctx, request: AuthorizeRequest) => boolean | Promise<boolean>;
	limits?: McpEventsLimits;
	/**
	 * The host's endpoint-verification action (`createSender(...).verifyEndpoint`
	 * wrapped in a host `"use node"` internal action). The component cannot run
	 * Node, so verification is a host function; `verifyEndpoint` below calls it.
	 */
	verifyEndpoint?: VerifyEndpointRef;
};

type RunQuery = Pick<GenericQueryCtx<GenericDataModel>, "runQuery">;
type RunMutation = Pick<GenericMutationCtx<GenericDataModel>, "runMutation">;
type RunAction = Pick<GenericActionCtx<GenericDataModel>, "runAction">;

export type Caller = { principal: string; tenant: string; hostClass?: string };

export class McpEvents<Ctx extends RunQuery = RunQuery> {
	constructor(
		private readonly component: McpEventsComponent,
		private readonly options: McpEventsOptions<Ctx>,
	) {}

	listEvents(ctx: RunQuery, opts: { paginationOpts: PaginationOptions; hostClass?: string }) {
		return ctx.runQuery(this.component.descriptors.listEvents, opts);
	}

	async subscribe(
		ctx: RunMutation & Ctx,
		caller: Caller,
		input: {
			url: string;
			eventName: string;
			arguments: JsonObject;
			secret: string;
			ttlMs?: number | null;
		},
	): Promise<SubscribeResult> {
		const authorized = await this.options.authorize(ctx, {
			principal: caller.principal,
			tenant: caller.tenant,
			eventName: input.eventName,
			arguments: input.arguments,
		});
		return await ctx.runMutation(this.component.subscriptions.subscribe, {
			principal: caller.principal,
			tenant: caller.tenant,
			authorized,
			hostClass: caller.hostClass,
			url: input.url,
			eventName: input.eventName,
			argumentsJson: JSON.stringify(input.arguments),
			secret: input.secret,
			ttlMs: input.ttlMs,
			limits: this.options.limits,
		});
	}

	unsubscribe(
		ctx: RunMutation,
		caller: Caller,
		input: { url: string; eventName: string; arguments: JsonObject },
	) {
		return ctx.runMutation(this.component.subscriptions.unsubscribe, {
			principal: caller.principal,
			url: input.url,
			eventName: input.eventName,
			argumentsJson: JSON.stringify(input.arguments),
		});
	}

	getSubscription(
		ctx: RunQuery,
		caller: Caller,
		input: { url: string; eventName: string; arguments: JsonObject },
	) {
		return ctx.runQuery(this.component.subscriptions.getSubscription, {
			principal: caller.principal,
			url: input.url,
			eventName: input.eventName,
			argumentsJson: JSON.stringify(input.arguments),
		});
	}

	deliveryStatus(
		ctx: RunQuery,
		caller: Caller,
		input: { url: string; eventName: string; arguments: JsonObject },
	) {
		return ctx.runQuery(this.component.subscriptions.deliveryStatus, {
			principal: caller.principal,
			url: input.url,
			eventName: input.eventName,
			argumentsJson: JSON.stringify(input.arguments),
			nowMs: Date.now(),
		});
	}

	/**
	 * Register the host's delivery-time authorize (X17): `handle` is
	 * `createFunctionHandle(<host query>)`, a query taking
	 * `{principal, tenant, eventName, argumentsJson}` and returning a boolean.
	 * The sender calls it before every delivery; `false` ends the subscription
	 * per the host profile; a throw is a deny for that round.
	 */
	registerAuthorize(ctx: RunMutation, handle: string) {
		return ctx.runMutation(this.component.config.registerAuthorize, { handle });
	}

	/**
	 * Register the function handle of the host's Node sender action
	 * (`createFunctionHandle(<host internal action>)`). The component's scheduler
	 * wakes the sender through it; with none registered nothing is scheduled.
	 */
	registerSender(ctx: RunMutation, handle: string) {
		return ctx.runMutation(this.component.config.registerSender, { handle });
	}

	/** Opt in to the scheduled delivery loop (emit then wakes the sender). */
	enableDelivery(ctx: RunMutation) {
		return ctx.runMutation(this.component.config.enableDelivery, {});
	}

	/**
	 * Confirm the callback endpoint (R59-R63) before subscribing, through the
	 * host's own verification action (`options.verifyEndpoint`). Raises
	 * CallbackEndpointError with a category reason when the endpoint fails it,
	 * and refuses outright when the host configured no verification action.
	 */
	verifyEndpoint(
		ctx: RunAction,
		caller: Caller,
		input: { url: string; secret: string; previousSecret?: string },
	) {
		const verify = this.options.verifyEndpoint;
		if (verify === undefined) {
			throw new Error("McpEvents: no verifyEndpoint action configured on the host");
		}
		return ctx.runAction(verify, {
			principal: caller.principal,
			tenant: caller.tenant,
			url: input.url,
			secret: input.secret,
			previousSecret: input.previousSecret,
		});
	}

	/** Called by the host in the same mutation as its own write (R15). */
	emit(
		ctx: RunMutation,
		input: {
			tenant: string;
			eventName: string;
			upstreamId: string;
			data: unknown;
			scopeArgs: JsonObject;
			occurredAtMs?: number;
		},
	): Promise<EmitResult> {
		return ctx.runMutation(this.component.emit.emit, {
			tenant: input.tenant,
			eventName: input.eventName,
			upstreamId: input.upstreamId,
			dataJson: JSON.stringify(input.data),
			scopeArgsJson: JSON.stringify(input.scopeArgs),
			occurredAtMs: input.occurredAtMs,
			limits: this.options.limits,
		});
	}

	/**
	 * The component's poll answer as stored: each event's `dataJson` is the JSON
	 * text. A host door returns this shape (a Convex return carries no arbitrary
	 * JSON), and the wire adapter parses it.
	 */
	async pollRaw(
		ctx: Ctx,
		caller: Caller,
		input: {
			eventName: string;
			arguments: JsonObject;
			cursor?: string | null;
			maxEvents?: number;
			maxAgeMs?: number;
			/** Passed in by a query that must stay deterministic; defaults to the clock. */
			nowMs?: number;
		},
	) {
		const authorized = await this.options.authorize(ctx, {
			principal: caller.principal,
			tenant: caller.tenant,
			eventName: input.eventName,
			arguments: input.arguments,
		});
		return await ctx.runQuery(this.component.poll.poll, {
			principal: caller.principal,
			tenant: caller.tenant,
			authorized,
			hostClass: caller.hostClass,
			eventName: input.eventName,
			argumentsJson: JSON.stringify(input.arguments),
			cursor: input.cursor,
			maxEvents: input.maxEvents,
			maxAgeMs: input.maxAgeMs,
			nowMs: input.nowMs ?? Date.now(),
			limits: this.options.limits,
		});
	}

	async poll(
		ctx: Ctx,
		caller: Caller,
		input: {
			eventName: string;
			arguments: JsonObject;
			cursor?: string | null;
			maxEvents?: number;
			maxAgeMs?: number;
			nowMs?: number;
		},
	) {
		const r = await this.pollRaw(ctx, caller, input);
		return {
			...r,
			events: r.events.map((e) => ({
				eventId: e.eventId,
				name: e.name,
				timestamp: e.timestamp,
				data: JSON.parse(e.dataJson) as unknown,
				cursor: e.cursor,
			})),
		};
	}
}
