/// <reference types="vite/client" />
// allow-missing-refs: new file
//
// Uploaded files belong to an organisation by its permanent ID, never by its
// name. A row written before the ID column keeps the comparison it always had,
// its stored name against the caller's own, until it is stamped.

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { deriveTenantTables } from "../migrations/tenantOrgIdInvariant";
import { packTarball } from "../okfBundleNode";
import schema from "../schema";

// biome-ignore lint/suspicious/noExplicitAny: kb actions are referenced by path, as in kbSeatVerifiedOrg.test.ts
const STORE = "kb:storeDocumentChunked" as any;
// biome-ignore lint/suspicious/noExplicitAny: string refs, as in okfUploadTicketClaim.test.ts
const VALIDATE = "okfBundleNode:validateOkfBundle" as any;
// biome-ignore lint/suspicious/noExplicitAny: string refs, as in okfImportStorageOwnership.test.ts
const IMPORT = "okfBundleNode:importOkfBundle" as any;
// biome-ignore lint/suspicious/noExplicitAny: string refs, as in okfImportStorageOwnership.test.ts
const EXPORT = "okfBundleNode:exportOkfBundle" as any;

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("search"),
	),
);
const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});
afterEach(() => {
	vi.useRealTimers();
});

const A = "org-a";
const B = "org-b";
const ID_A = testClerkOrgId(A);
const ID_B = testClerkOrgId(B);
const BODY = "# Title\n\nSome text.";
const SHA = createHash("sha256").update(BODY).digest("hex");

const asMaster = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" } as Identity);
/** A member is who its verified `org_id` says; the slug is only the label now. */
const asMember = (t: T, clerkOrgId: string) =>
	t.withIdentity({
		subject: `user-${clerkOrgId}`,
		tokenIdentifier: `test|user-${clerkOrgId}`,
		org_id: clerkOrgId,
	} as Identity);

async function addMapping(
	t: T,
	slug: string,
	clerkOrgId: string | undefined,
	isActive = true,
) {
	return await t.run(async (ctx) =>
		ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: slug,
			...(clerkOrgId === undefined ? {} : { clerkOrgId }),
			allowedOrchestrators: ["sigma"],
			scopes: ["view-own-tasks"],
			displayName: slug,
			isActive,
			createdAt: Date.now(),
		}),
	);
}

async function world(): Promise<T> {
	const t = createT();
	await addMapping(t, A, ID_A);
	await addMapping(t, B, ID_B);
	return t;
}

/** A's mapping is renamed, then B takes the released name. */
async function renameAThenBTakesItsName(t: T) {
	vi.advanceTimersByTime(60_000);
	await t.run(async (ctx) => {
		for (const row of await ctx.db.query("client_org_mapping").collect()) {
			if (row.clerkOrgId === ID_A)
				await ctx.db.patch(row._id, { clerkOrgSlug: "org-a-renamed" });
			if (row.clerkOrgId === ID_B)
				await ctx.db.patch(row._id, { clerkOrgSlug: A });
		}
	});
}

const upload = (t: T, bytes: string | Uint8Array<ArrayBuffer> = BODY) =>
	t.run(async (ctx) => ctx.storage.store(new Blob([bytes])));

const issue = (t: T, clerkOrgId: string, orgId: string, sha256 = SHA) =>
	asMember(t, clerkOrgId).mutation(
		api.kbMutations.generateUploadUrlWithTicket,
		{ orgId, namespace: `team/${orgId}`, sha256 },
	);

const claim = (
	t: T,
	clerkOrgId: string,
	storageId: Id<"_storage">,
	ticket: string,
) =>
	asMember(t, clerkOrgId).mutation(api.kbMutations.claimUpload, {
		storageId,
		ticket,
	});

async function claimedBy(t: T, clerkOrgId: string, orgId: string) {
	const { ticket } = await issue(t, clerkOrgId, orgId);
	const storageId = await upload(t);
	await claim(t, clerkOrgId, storageId, ticket);
	return storageId;
}

const store = (
	t: T,
	clerkOrgId: string,
	orgId: string,
	storageId: Id<"_storage">,
) =>
	asMember(t, clerkOrgId).action(STORE, {
		storageId,
		mimeType: "text/markdown",
		filename: "a.md",
		orgId,
		namespace: `team/${orgId}`,
	});

const uploadsOf = (t: T) =>
	t.run(async (ctx) => ctx.db.query("kbUploads").collect());
const ticketsOf = (t: T) =>
	t.run(async (ctx) => ctx.db.query("uploadTickets").collect());

async function bundle() {
	const buf = await packTarball([
		{
			path: "index.md",
			content: '---\nokf_version: "0.1"\ntype: index\n---\n# Bundle\n',
		},
	]);
	return new Uint8Array(buf);
}

const validate = (t: T, clerkOrgId: string, storageId: Id<"_storage">) =>
	asMember(t, clerkOrgId).action(VALIDATE, { storageId });
const importBundle = (
	t: T,
	clerkOrgId: string,
	orgId: string,
	storageId: Id<"_storage">,
) =>
	asMember(t, clerkOrgId).action(IMPORT, {
		storageId,
		targetNamespace: `team/${orgId}`,
		mode: "dry-run",
	});

async function claimedBundle(t: T, clerkOrgId: string, orgId: string) {
	const bytes = await bundle();
	const sha = createHash("sha256").update(bytes).digest("hex");
	const { ticket } = await issue(t, clerkOrgId, orgId, sha);
	const storageId = await upload(t, bytes);
	await claim(t, clerkOrgId, storageId, ticket);
	return storageId;
}

describe("every new upload row carries the organisation's permanent ID", () => {
	test("a member's ticket and binding", async () => {
		const t = await world();
		await claimedBy(t, ID_A, A);
		expect(await ticketsOf(t)).toMatchObject([{ orgId: A, clerkOrgId: ID_A }]);
		expect(await uploadsOf(t)).toMatchObject([{ orgId: A, clerkOrgId: ID_A }]);
	});

	test("a service-account ticket takes the claimed organisation's label and ID, whether it names it by name or by ID", async () => {
		const t = await world();
		for (const orgId of [B, ID_B]) {
			await asMaster(t).mutation(api.kbMutations.generateUploadUrlWithTicket, {
				orgId,
				namespace: `team/${orgId}`,
				sha256: SHA,
				verifiedOrg: { orgSlug: B },
			});
		}
		expect(await ticketsOf(t)).toMatchObject([
			{ orgId: B, clerkOrgId: ID_B },
			{ orgId: B, clerkOrgId: ID_B },
		]);
	});

	test.each([
		[
			"no mapping",
			"org-none",
			false,
			/^RBAC_DENIED: verifiedOrg names no active organisation "org-none".*"reason":"org-not-active","door":"kbMutations:generateUploadUrlWithTicket"/,
		],
		[
			"a mapping with no ID",
			"org-noid",
			true,
			/^RBAC_DENIED: "kbMutations:generateUploadUrlWithTicket".*"orgSlug":"org-noid","reason":"not-fleet-master"/,
		],
		["a mapping with an empty ID", "org-empty", true, /ORG_MAPPING_NOT_FOUND/],
	])("a claim naming %s is refused and no ticket is written", async (_l, orgId, mapped, refusal) => {
		const t = await world();
		if (mapped)
			await addMapping(t, orgId, orgId === "org-empty" ? "" : undefined);
		await expect(
			asMaster(t).mutation(api.kbMutations.generateUploadUrlWithTicket, {
				orgId,
				namespace: `team/${orgId}`,
				sha256: SHA,
				verifiedOrg: { orgSlug: orgId },
			}),
		).rejects.toThrow(refusal);
		expect(await ticketsOf(t)).toHaveLength(0);
	});

	test.each([
		undefined,
		"",
	])("the export binding with the ID %j is refused", async (clerkOrgId) => {
		const t = await world();
		const storageId = await upload(t);
		await expect(
			t.mutation(internal.kbMutations.bindOrAssertStorageOwnership, {
				storageId,
				orgId: A,
				clerkOrgId,
			}),
		).rejects.toThrow(/ORG_MAPPING_NOT_FOUND/);
		expect(await uploadsOf(t)).toHaveLength(0);
	});
});

describe("the same organisation: claim, ingest, export, validate, import", () => {
	test("claim then ingest", async () => {
		const t = await world();
		const storageId = await claimedBy(t, ID_A, A);
		const r = await store(t, ID_A, A, storageId);
		expect(r.chunkCount).toBeGreaterThan(0);
	});

	test("claim then validate and import", async () => {
		const t = await world();
		const storageId = await claimedBundle(t, ID_A, A);
		await expect(validate(t, ID_A, storageId)).resolves.toBeDefined();
		await expect(importBundle(t, ID_A, A, storageId)).resolves.toBeDefined();
	});

	test("an export is bound to the exporter's ID and validates after a rename", async () => {
		const t = await world();
		const { storageId } = await asMember(t, ID_A).action(EXPORT, {
			namespace: `team/${A}`,
			format: "tarball",
			urlTtl: 0,
		});
		expect(await uploadsOf(t)).toMatchObject([{ orgId: A, clerkOrgId: ID_A }]);
		await renameAThenBTakesItsName(t);
		await expect(validate(t, ID_A, storageId)).resolves.toBeDefined();
		await expect(validate(t, ID_B, storageId)).rejects.toThrow(
			/AUTH_STORAGE_NOT_OWNED/,
		);
	});
});

describe("after a rename, the file follows the organisation, not the name", () => {
	test("A keeps its file: ingest, validate, import", async () => {
		const t = await world();
		const doc = await claimedBy(t, ID_A, A);
		const okf = await claimedBundle(t, ID_A, A);
		await renameAThenBTakesItsName(t);
		const r = await store(t, ID_A, "org-a-renamed", doc);
		expect(r.chunkCount).toBeGreaterThan(0);
		await expect(validate(t, ID_A, okf)).resolves.toBeDefined();
		await expect(
			importBundle(t, ID_A, "org-a-renamed", okf),
		).resolves.toBeDefined();
	});

	test("B, holding A's old name, is refused A's file", async () => {
		const t = await world();
		const doc = await claimedBy(t, ID_A, A);
		const okf = await claimedBundle(t, ID_A, A);
		await renameAThenBTakesItsName(t);
		await expect(store(t, ID_B, A, doc)).rejects.toThrow(
			/AUTH_STORAGE_NOT_OWNED/,
		);
		await expect(validate(t, ID_B, okf)).rejects.toThrow(
			/AUTH_STORAGE_NOT_OWNED/,
		);
		await expect(importBundle(t, ID_B, A, okf)).rejects.toThrow(
			/AUTH_STORAGE_NOT_OWNED/,
		);
		await expect(
			t.mutation(internal.kbMutations.bindOrAssertStorageOwnership, {
				storageId: doc,
				orgId: A,
				clerkOrgId: ID_B,
			}),
		).rejects.toThrow(/AUTH_STORAGE_NOT_OWNED/);
	});

	test("B cannot claim A's already bound file with a ticket of its own", async () => {
		const t = await world();
		await renameAThenBTakesItsName(t);
		// The ticket first: a blob older than its ticket is refused before owner.
		const { ticket } = await issue(t, ID_B, A);
		const doc = await claimedBy(t, ID_A, "org-a-renamed");
		await expect(claim(t, ID_B, doc, ticket)).rejects.toThrow(
			/AUTH_STORAGE_NOT_OWNED/,
		);
	});

	test("the fleet master, naming the organisation, ingests its claimed file", async () => {
		const t = await world();
		const doc = await claimedBy(t, ID_A, A);
		const r = await asMaster(t).action(STORE, {
			storageId: doc,
			mimeType: "text/markdown",
			filename: "a.md",
			orgId: A,
			namespace: `team/${A}`,
		});
		expect(r.chunkCount).toBeGreaterThan(0);
	});

	test("A's ingest goes by its verified ID when a second mapping has its name", async () => {
		const t = await world();
		const doc = await claimedBy(t, ID_A, A);
		await addMapping(t, A, testClerkOrgId("org-dup"));
		const r = await store(t, ID_A, A, doc);
		expect(r.chunkCount).toBeGreaterThan(0);
	});

	test("A's pending ticket: refused to B, honoured for A", async () => {
		const t = await world();
		const { ticket } = await issue(t, ID_A, A);
		await renameAThenBTakesItsName(t);
		const storageId = await upload(t);
		await expect(claim(t, ID_B, storageId, ticket)).rejects.toThrow(
			/AUTH_UPLOAD_TICKET_NOT_YOURS/,
		);
		await expect(claim(t, ID_A, storageId, ticket)).resolves.toMatchObject({
			storageId,
		});
		expect(await uploadsOf(t)).toMatchObject([{ clerkOrgId: ID_A }]);
	});
});

/** A row as written before the ID column (or with an empty one). */
async function oldRow(t: T, orgId: string, clerkOrgId?: string) {
	const storageId = await upload(t);
	await t.run(async (ctx) =>
		ctx.db.insert("kbUploads", {
			storageId,
			orgId,
			...(clerkOrgId === undefined ? {} : { clerkOrgId }),
			createdAt: Date.now(),
		}),
	);
	return storageId;
}

async function oldTicket(
	t: T,
	orgId: string,
	storageBytes: string,
	clerkOrgId?: string,
) {
	const ticket = `old-ticket-${orgId}-${clerkOrgId ?? "none"}`;
	await t.run(async (ctx) =>
		ctx.db.insert("uploadTickets", {
			ticketHash: createHash("sha256").update(ticket).digest("hex"),
			orgId,
			...(clerkOrgId === undefined ? {} : { clerkOrgId }),
			contentSha256: createHash("sha256").update(storageBytes).digest("hex"),
			createdAt: Date.now(),
			expiresAt: Date.now() + 600_000,
		}),
	);
	return ticket;
}

const assertClaimed = (
	t: T,
	storageId: Id<"_storage">,
	clerkOrgId: string,
	orgId = A,
) =>
	t.mutation(internal.kbMutations.assertStorageClaimedBy, {
		storageId,
		orgId,
		clerkOrgId,
	});

const bind = (t: T, storageId: Id<"_storage">, clerkOrgId: string, orgId = A) =>
	t.mutation(internal.kbMutations.bindOrAssertStorageOwnership, {
		storageId,
		orgId,
		clerkOrgId,
	});

/** A bundle bound by a row written before the ID column. */
async function oldBundle(t: T, orgId: string, clerkOrgId?: string) {
	const storageId = await upload(t, await bundle());
	await t.run(async (ctx) =>
		ctx.db.insert("kbUploads", {
			storageId,
			orgId,
			...(clerkOrgId === undefined ? {} : { clerkOrgId }),
			createdAt: Date.now(),
		}),
	);
	return storageId;
}

describe.each([
	["no stored ID", undefined],
	["an empty stored ID", ""],
])("an old row with %s is compared by its stored name", (_label, stored) => {
	test("served to the organisation whose name is stored", async () => {
		const t = await world();
		const doc = await oldRow(t, A, stored);
		await expect(assertClaimed(t, doc, ID_A)).resolves.toBeNull();
		await expect(bind(t, doc, ID_A)).resolves.toBeNull();
		const okf = await oldBundle(t, A, stored);
		await expect(validate(t, ID_A, okf)).resolves.toBeDefined();
		await expect(importBundle(t, ID_A, A, okf)).resolves.toBeDefined();
		const ticket = await oldTicket(t, A, BODY, stored);
		const fresh = await upload(t);
		await expect(claim(t, ID_A, fresh, ticket)).resolves.toMatchObject({
			orgId: A,
		});
	});

	test("refused to any other name", async () => {
		const t = await world();
		const doc = await oldRow(t, A, stored);
		await expect(assertClaimed(t, doc, ID_B, B)).rejects.toThrow(
			/AUTH_STORAGE_NOT_OWNED/,
		);
		await expect(bind(t, doc, ID_B, B)).rejects.toThrow(
			/AUTH_STORAGE_NOT_OWNED/,
		);
		const okf = await oldBundle(t, A, stored);
		await expect(validate(t, ID_B, okf)).rejects.toThrow(
			/AUTH_STORAGE_NOT_OWNED/,
		);
		await expect(importBundle(t, ID_B, B, okf)).rejects.toThrow(
			/AUTH_STORAGE_NOT_OWNED/,
		);
		const ticket = await oldTicket(t, A, BODY, stored);
		const fresh = await upload(t);
		await expect(claim(t, ID_B, fresh, ticket)).rejects.toThrow(
			/AUTH_UPLOAD_TICKET_NOT_YOURS/,
		);
		// B's own ticket, issued before the blob, on A's already bound file.
		const own = await issue(t, ID_B, B);
		const bound = await oldRow(t, A, stored);
		await expect(claim(t, ID_B, bound, own.ticket)).rejects.toThrow(
			/AUTH_STORAGE_NOT_OWNED/,
		);
	});

	test("no date rule: served by name though that name's mapping is newer", async () => {
		const t = createT();
		const doc = await oldRow(t, A, stored);
		vi.advanceTimersByTime(60_000);
		await addMapping(t, A, ID_A);
		await expect(assertClaimed(t, doc, ID_A)).resolves.toBeNull();
	});

	test("KNOWN LIMIT until stamped: whoever takes the old name is served", async () => {
		const t = await world();
		const doc = await oldRow(t, A, stored);
		await renameAThenBTakesItsName(t);
		await expect(assertClaimed(t, doc, ID_B)).resolves.toBeNull();
		await expect(assertClaimed(t, doc, ID_A, "org-a-renamed")).rejects.toThrow(
			/AUTH_STORAGE_NOT_OWNED/,
		);
	});
});

describe("the ID backfill stamps old kbUploads rows", () => {
	const run = (t: T, dryRun?: boolean) =>
		t.mutation(internal.migrations.backfill_org_clerk_id.run, {
			table: "kbUploads",
			...(dryRun === undefined ? {} : { dryRun }),
		});

	test("dry run by default, then the stamp, never past the age check", async () => {
		const t = await world();
		vi.advanceTimersByTime(60_000);
		const resolvable = await oldRow(t, A);
		const unresolvable = await oldRow(t, "org-late");
		vi.advanceTimersByTime(60_000);
		await addMapping(t, "org-late", testClerkOrgId("org-late"));

		expect(await run(t)).toMatchObject({
			dryRun: true,
			toFill: 1,
			filled: 0,
			undecidableByReason: { mappingNewerThanRow: 1 },
		});
		expect((await uploadsOf(t)).map((r) => r.clerkOrgId)).toEqual([
			undefined,
			undefined,
		]);

		expect(await run(t, false)).toMatchObject({ toFill: 1, filled: 1 });
		const byId = new Map(
			(await uploadsOf(t)).map((r) => [r.storageId, r.clerkOrgId]),
		);
		expect(byId.get(resolvable)).toBe(ID_A);
		expect(byId.get(unresolvable)).toBeUndefined();

		// Once stamped, the file follows the organisation: the known limit is gone.
		await renameAThenBTakesItsName(t);
		await expect(assertClaimed(t, resolvable, ID_A)).resolves.toBeNull();
		await expect(assertClaimed(t, resolvable, ID_B)).rejects.toThrow(
			/AUTH_STORAGE_NOT_OWNED/,
		);
	});
});

describe("the schema column", () => {
	test("both tables are tenant tables with a permanent-ID column", () => {
		const derived = deriveTenantTables(
			schema.tables as unknown as Parameters<typeof deriveTenantTables>[0],
		);
		for (const table of ["kbUploads", "uploadTickets"]) {
			expect(derived.find((d) => d.table === table)).toEqual({
				table,
				slugField: "orgId",
				idField: "clerkOrgId",
			});
		}
	});
});
