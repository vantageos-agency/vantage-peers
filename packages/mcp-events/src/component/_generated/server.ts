/**
 * Typed function builders for the component, bound to its own schema.
 * Hand-maintained until `npx convex codegen` is run against a host app that
 * registers the component (slice 3); the shape matches what codegen emits.
 */
import {
	type DataModelFromSchemaDefinition,
	type DocumentByName,
	type TableNamesInDataModel,
	type ActionBuilder,
	type GenericMutationCtx,
	type GenericQueryCtx,
	type MutationBuilder,
	type QueryBuilder,
	actionGeneric,
	internalActionGeneric,
	internalMutationGeneric,
	internalQueryGeneric,
	mutationGeneric,
	queryGeneric,
} from "convex/server";
import type { GenericId } from "convex/values";
import type schema from "../schema";

export type DataModel = DataModelFromSchemaDefinition<typeof schema>;
export type Doc<T extends TableNamesInDataModel<DataModel>> = DocumentByName<DataModel, T>;
export type Id<T extends TableNamesInDataModel<DataModel>> = GenericId<T>;
export type QueryCtx = GenericQueryCtx<DataModel>;
export type MutationCtx = GenericMutationCtx<DataModel>;

export const query = queryGeneric as QueryBuilder<DataModel, "public">;
export const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
export const internalQuery = internalQueryGeneric as QueryBuilder<
	DataModel,
	"internal"
>;
export const internalMutation = internalMutationGeneric as MutationBuilder<
	DataModel,
	"internal"
>;
export const internalAction = internalActionGeneric as ActionBuilder<
	DataModel,
	"internal"
>;
export const action = actionGeneric as ActionBuilder<DataModel, "public">;
