/// <reference types="vite/client" />
// VantagePeers Cloud. `fetchCappedOrOverflow` (convex/briefingNotes.ts) turns the
// platform's byte-ceiling error, and no other, into an overflowed empty page.
// The other error here is the read's own: a member's `updatedSince` filter that
// examines more than PAGE_SCAN_CAP rows throws from inside the fetch.
import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import { PAGE_SCAN_CAP } from "../lib/scanCap";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

const ORG = "org-scan";

describe("briefingNotes.list — an error that is not the byte ceiling", () => {
	test("propagates unchanged, never as an overflowed page", async () => {
		const t = convexTest(schema, modules);
		const since = Date.now();
		await t.run(async (ctx) => {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: ORG,
				clerkOrgId: testClerkOrgId(ORG),
				allowedOrchestrators: ["seat-x"],
				scopes: ["view-own-tasks"],
				displayName: ORG,
				isActive: true,
				createdAt: 1,
			});
			for (let i = 0; i <= PAGE_SCAN_CAP; i++) {
				await ctx.db.insert("briefingNotes", {
					title: `stale-${i}`,
					topic: "fictitious-topic",
					participants: ["seat-x"],
					content: "x",
					createdBy: "seat-x",
					createdAt: 1,
					orgId: ORG,
					clerkOrgId: testClerkOrgId(ORG),
				});
			}
		});

		const member = t.withIdentity({
			subject: "member-of-org-scan",
			organizationSlug: ORG,
			org_id: testClerkOrgId(ORG),
			org_role: "org:member",
		} as Parameters<typeof t.withIdentity>[0]);
		await expect(
			member.query(api.briefingNotes.list, { updatedSince: since }),
		).rejects.toThrow(
			`briefingNotes:list: SCAN_CAP_EXCEEDED — more than ${PAGE_SCAN_CAP} rows had to be examined`,
		);
	});
});
