/// <reference types="vite/client" />
// Write scope of the upload doors: uploadTickets (generateUploadUrlWithTicket,
// claimUpload) and kbUploads (claimUpload, exportOkfBundle), four poles each.

import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import schema from "../schema";

// biome-ignore lint/suspicious/noExplicitAny: string ref, codegen-lag workaround
const EXPORT_REF = "okfBundleNode:exportOkfBundle" as any;

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);
const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

const BYTES = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]);
const SHA = createHash("sha256").update(BYTES).digest("hex");
const A_ID = testClerkOrgId("org-a");
const B_ID = testClerkOrgId("org-b");

async function seed(t: T) {
	await t.run(async (ctx) => {
		for (const slug of ["org-a", "org-b"]) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: ["sigma"],
				scopes: ["view-own-tasks"],
				displayName: slug,
				isActive: true,
				createdAt: 1,
			});
		}
	});
}

const member = (t: T, slug: string) =>
	t.withIdentity({
		subject: `user-${slug}`,
		tokenIdentifier: `test|user-${slug}`,
		organizationId: slug,
		org_id: testClerkOrgId(slug),
		org_role: "org:member",
	} as Parameters<T["withIdentity"]>[0]);
const preOrg = (t: T) =>
	t.withIdentity({ subject: "signed-in-with-no-organisation" });
const service = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" });

const mint = (caller: ReturnType<typeof member>, orgId: string) =>
	caller.mutation(api.kbMutations.generateUploadUrlWithTicket, {
		orgId,
		namespace: `team/${orgId}`,
		sha256: SHA,
	});
const store = (t: T) =>
	t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array(BYTES)])));
const tickets = (t: T) =>
	t.run((ctx) => ctx.db.query("uploadTickets").collect());
const uploads = (t: T) => t.run((ctx) => ctx.db.query("kbUploads").collect());

/** The refusal's text, unescaped, so the JSON payload can be matched. */
async function refusal(p: Promise<unknown>): Promise<string> {
	try {
		await p;
		return "SERVED";
	} catch (err) {
		return String((err as { data?: unknown }).data ?? err).replace(/\\/g, "");
	}
}

describe("uploadTickets write scope", () => {
	test("uploadTickets W1 derives: a member's ticket is stamped with its own org slug and Clerk org ID", async () => {
		const t = createT();
		await seed(t);
		await mint(member(t, "org-a"), "org-a");
		const all = await tickets(t);
		expect(all).toHaveLength(1);
		expect(all[0]).toMatchObject({ orgId: "org-a", clerkOrgId: A_ID });
	});

	test("uploadTickets W2 foreign: a member can neither mint for org-b nor consume org-b's ticket", async () => {
		const t = createT();
		await seed(t);
		const b = await mint(member(t, "org-b"), "org-b");
		const before = await tickets(t);
		await expect(mint(member(t, "org-a"), "org-b")).rejects.toThrow(
			/RBAC_DENIED/,
		);
		const storageId = await store(t);
		await expect(
			member(t, "org-a").mutation(api.kbMutations.claimUpload, {
				storageId,
				ticket: b.ticket,
			}),
		).rejects.toThrow(/AUTH_UPLOAD_TICKET_NOT_YOURS/);
		expect(await tickets(t)).toEqual(before);
		expect(before[0]).toMatchObject({ orgId: "org-b", clerkOrgId: B_ID });
	});

	test("uploadTickets W3 refuse: a signed-in caller with no organisation, and an anonymous one, mint and consume nothing", async () => {
		const t = createT();
		await seed(t);
		const a = await mint(member(t, "org-a"), "org-a");
		const before = await tickets(t);
		const storageId = await store(t);
		for (const caller of [preOrg(t), t]) {
			for (const call of [
				mint(caller, "org-a"),
				caller.mutation(api.kbMutations.claimUpload, {
					storageId,
					ticket: a.ticket,
				}),
			]) {
				const text = await refusal(call);
				expect(text).toMatch(/RBAC_DENIED/);
				expect(text).toContain('"orgSlug":null');
			}
		}
		expect(await tickets(t)).toEqual(before);
	});

	test("uploadTickets W4 master: the service account with a verified org mints and consumes for that org", async () => {
		const t = createT();
		await seed(t);
		const verifiedOrg = { orgSlug: "org-a", orgId: A_ID };
		const r = await service(t).mutation(
			api.kbMutations.generateUploadUrlWithTicket,
			{ orgId: "org-a", namespace: "team/org-a", sha256: SHA, verifiedOrg },
		);
		const storageId = await store(t);
		await service(t).mutation(api.kbMutations.claimUpload, {
			storageId,
			ticket: r.ticket,
			verifiedOrg,
		});
		const all = await tickets(t);
		expect(all).toHaveLength(1);
		expect(all[0]).toMatchObject({
			orgId: "org-a",
			clerkOrgId: A_ID,
			storageId,
		});
		expect(all[0].usedAt).toBeDefined();
	});
});

describe("kbUploads write scope", () => {
	test("kbUploads W1 derives: claim and export bind the blob to the member's own org slug and Clerk org ID", async () => {
		const t = createT();
		await seed(t);
		const a = await mint(member(t, "org-a"), "org-a");
		const storageId = await store(t);
		await member(t, "org-a").mutation(api.kbMutations.claimUpload, {
			storageId,
			ticket: a.ticket,
		});
		await member(t, "org-a").action(EXPORT_REF, {
			namespace: "team/org-a",
			format: "tarball",
		});
		const all = await uploads(t);
		expect(all).toHaveLength(2);
		for (const row of all)
			expect(row).toMatchObject({ orgId: "org-a", clerkOrgId: A_ID });
	});

	test("kbUploads W2 foreign: a member cannot take org-b's bound blob nor export org-b's namespace", async () => {
		const t = createT();
		await seed(t);
		const a = await mint(member(t, "org-a"), "org-a");
		const storageId = await store(t);
		await t.run((ctx) =>
			ctx.db.insert("kbUploads", {
				storageId,
				orgId: "org-b",
				clerkOrgId: B_ID,
				createdAt: 1,
			}),
		);
		const before = await uploads(t);
		await expect(
			member(t, "org-a").mutation(api.kbMutations.claimUpload, {
				storageId,
				ticket: a.ticket,
			}),
		).rejects.toThrow(/AUTH_STORAGE_NOT_OWNED/);
		await expect(
			member(t, "org-a").action(EXPORT_REF, {
				namespace: "team/org-b",
				format: "tarball",
			}),
		).rejects.toThrow(/RBAC_DENIED/);
		expect(await uploads(t)).toEqual(before);
	});

	test("kbUploads W3 refuse: a signed-in caller with no organisation, and an anonymous one, bind nothing", async () => {
		const t = createT();
		await seed(t);
		const a = await mint(member(t, "org-a"), "org-a");
		const storageId = await store(t);
		for (const [caller, exportRefusal] of [
			[preOrg(t), '"orgSlug":null'],
			// No verified subject at all: the export door raises the package's refusal.
			[t, "no-verified-subject"],
		] as const) {
			const claim = await refusal(
				caller.mutation(api.kbMutations.claimUpload, {
					storageId,
					ticket: a.ticket,
				}),
			);
			expect(claim).toMatch(/RBAC_DENIED/);
			expect(claim).toContain('"orgSlug":null');
			const exported = await refusal(
				caller.action(EXPORT_REF, {
					namespace: "team/org-a",
					format: "tarball",
				}),
			);
			expect(exported).toMatch(/RBAC_DENIED/);
			expect(exported).toContain(exportRefusal);
		}
		expect(await uploads(t)).toEqual([]);
	});

	test("kbUploads W4 master: the service account with a verified org binds the blob for that org", async () => {
		const t = createT();
		await seed(t);
		const a = await mint(member(t, "org-a"), "org-a");
		const storageId = await store(t);
		await service(t).mutation(api.kbMutations.claimUpload, {
			storageId,
			ticket: a.ticket,
			verifiedOrg: { orgSlug: "org-a", orgId: A_ID },
		});
		const all = await uploads(t);
		expect(all).toHaveLength(1);
		expect(all[0]).toMatchObject({
			storageId,
			orgId: "org-a",
			clerkOrgId: A_ID,
		});
	});
});
