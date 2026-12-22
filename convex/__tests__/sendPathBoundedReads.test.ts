/// <reference types="vite/client" />
//
// Task k179vjhm4skpnn21p4sf8mdb758mgcnh - the send path (convex/messages.ts) must not
// read whole tables it does not need. Two kinds of pole:
//
//  1. SEMANTIC poles: with a FOREIGN tenant's profiles / client_org_mapping rows and
//     extra in-tenant rows seeded, the recipients a send resolves and the receipts a
//     broadcast writes are exactly the in-scope set. These pass before and after the
//     change: they pin that bounding the reads did not change who receives.
//  2. A BOUNDEDNESS pole. convex-test exposes no read counter, so reads cannot be
//     observed at run time; the pole is structural. It parses convex/messages.ts with
//     the TypeScript AST and lists every `db.query(<table>)...collect()` chain with no
//     index (the same definition as scripts/enumerate-bare-collects.mjs), per
//     enclosing function. The residual set below is DECLARED, not tolerated: each
//     entry is a read whose bound cannot be had without changing who receives or who
//     may send. A new bare read, or an old one coming back, fails here.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { describe, expect, test } from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([p]) => !p.includes("ragSync") && !p.includes("backfill"),
	),
);
const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

const asMaster = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" } as Parameters<
		T["withIdentity"]
	>[0]);
const asTenant = (t: T, slug: string) =>
	t.withIdentity({
		subject: `user-${slug}`,
		organizationId: slug,
		org_id: testClerkOrgId(slug),
	} as Parameters<T["withIdentity"]>[0]);

async function seedProfile(t: T, orchestratorId: string, instanceId?: string) {
	await t.run(async (ctx) => {
		await ctx.db.insert("profiles", {
			orchestratorId,
			instanceId,
			name: instanceId ?? orchestratorId,
			static: { role: orchestratorId, workspace: "test", capabilities: [] },
			dynamic: { lastSeen: Date.now(), sessionCount: 1 },
		});
	});
}

async function seedOrg(
	t: T,
	clerkOrgSlug: string,
	allowedOrchestrators: string[],
	agentNames: string[] = [],
	isActive = true,
) {
	await t.run(async (ctx) => {
		const allowedAgentIds = [];
		for (const name of agentNames) {
			allowedAgentIds.push(
				await ctx.db.insert("agents", {
					orgSlug: clerkOrgSlug,
					clerkOrgId: testClerkOrgId(clerkOrgSlug),
					name,
					normalizedName: name,
					isActive: true,
					createdAt: Date.now(),
				}),
			);
		}
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug,
			clerkOrgId: testClerkOrgId(clerkOrgSlug),
			allowedOrchestrators,
			allowedAgentIds,
			scopes: ["view-own-tasks", "view-own-missions"],
			displayName: clerkOrgSlug,
			isActive,
			createdAt: Date.now(),
		});
	});
}

async function receiptsOf(t: T, messageId: string) {
	const all = await t.run((ctx) => ctx.db.query("messageReceipts").collect());
	return all
		.filter((r) => r.messageId === messageId)
		.map((r) => ({ recipient: r.recipient, instance: r.recipientInstanceId }))
		.sort((a, b) => a.recipient.localeCompare(b.recipient));
}

async function seedTwoTenantsWithNoise(t: T) {
	// tenant-a is the caller's org; tenant-b is FOREIGN; tenant-c is a FOREIGN org
	// switched off (its orchestrators are still client-bound).
	await seedOrg(t, "tenant-a", ["victor", "noe", "lea"], ["noe", "lea"]);
	await seedOrg(t, "tenant-b", ["marie", "paul"], ["marie", "paul"]);
	await seedOrg(t, "tenant-c", ["zoe"], [], false);
	for (const o of ["victor", "noe", "lea", "marie", "paul", "zoe", "pi", "eta"]) {
		await seedProfile(t, o, `${o}-1`);
	}
	// extra rows that must change nothing
	await seedProfile(t, "marie", "marie-2");
	await seedProfile(t, "orphanrole");
}

describe("send path: recipients are the in-scope set, whatever else is stored", () => {
	test("client emitter, direct send by role and by instance: in-roster parts are delivered", async () => {
		const t = createT();
		await seedTwoTenantsWithNoise(t);
		const id = await asTenant(t, "tenant-a").mutation(api.messages.sendMessage, {
			from: "victor",
			channel: "noe,lea-1",
			content: "hello",
		});
		expect(await receiptsOf(t, id)).toEqual([
			{ recipient: "lea", instance: "lea-1" },
			{ recipient: "noe", instance: undefined },
		]);
	});

	test("client emitter: a foreign tenant's role, instance, or an unknown name is refused", async () => {
		const t = createT();
		await seedTwoTenantsWithNoise(t);
		for (const channel of ["marie", "marie-2", "pi", "orphanrole", "nobody", "noe,marie"]) {
			await expect(
				asTenant(t, "tenant-a").mutation(api.messages.sendMessage, {
					from: "victor",
					channel,
					content: "x",
				}),
			).rejects.toThrow(/RBAC_DENIED|INVALID_RECIPIENTS/);
		}
		expect(await t.run((ctx) => ctx.db.query("messageReceipts").collect())).toHaveLength(0);
	});

	test("an instance id held by two profiles is owned by the LAST one written", async () => {
		const t = createT();
		await seedOrg(t, "tenant-a", ["victor", "noe"], ["noe"]);
		await seedOrg(t, "tenant-b", ["marie"], ["marie"]);
		await seedProfile(t, "victor");
		await seedProfile(t, "noe", "shared-1");
		await seedProfile(t, "marie", "shared-1"); // written last: owns "shared-1"
		await expect(
			asTenant(t, "tenant-a").mutation(api.messages.sendMessage, {
				from: "victor",
				channel: "shared-1",
				content: "x",
			}),
		).rejects.toThrow(/RBAC_DENIED/);
	});

	test("master direct send reaches any known role or instance, refuses an unknown one", async () => {
		const t = createT();
		await seedTwoTenantsWithNoise(t);
		const id = await asMaster(t).mutation(api.messages.sendMessage, {
			from: "pi",
			channel: "eta,marie-2",
			content: "x",
		});
		expect(await receiptsOf(t, id)).toEqual([
			{ recipient: "eta", instance: undefined },
			{ recipient: "marie", instance: "marie-2" },
		]);
		await expect(
			asMaster(t).mutation(api.messages.sendMessage, {
				from: "pi",
				channel: "nobody",
				content: "x",
			}),
		).rejects.toThrow(/RBAC_DENIED|INVALID_RECIPIENTS/);
	});

	test("client broadcast writes one receipt per roster agent, none for foreign rows", async () => {
		const t = createT();
		await seedTwoTenantsWithNoise(t);
		const id = await asTenant(t, "tenant-a").mutation(api.messages.sendMessage, {
			from: "victor",
			channel: "broadcast",
			content: "x",
		});
		expect((await receiptsOf(t, id)).map((r) => r.recipient)).toEqual(["lea", "noe"]);
	});

	test("master broadcast: every profile that is not client-bound (active or not), once each", async () => {
		const t = createT();
		await seedTwoTenantsWithNoise(t);
		const id = await asMaster(t).mutation(api.messages.sendMessage, {
			from: "pi",
			channel: "broadcast",
			content: "x",
		});
		expect((await receiptsOf(t, id)).map((r) => r.recipient)).toEqual(["eta", "orphanrole"]);
	});
});

// ---- boundedness (structural) -------------------------------------------------

type BareRead = { fn: string; table: string; underMasterBranch: boolean };

function bareReadsOf(file: string): BareRead[] {
	const src = fs.readFileSync(file, "utf8");
	const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
	const out: BareRead[] = [];
	const unwrap = (e: ts.Expression): ts.Expression =>
		ts.isParenthesizedExpression(e) || ts.isAwaitExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)
			? unwrap(e.expression)
			: e;
	const visit = (n: ts.Node) => {
		if (
			ts.isCallExpression(n) &&
			ts.isPropertyAccessExpression(n.expression) &&
			n.expression.name.text === "collect"
		) {
			let cur: ts.Expression = unwrap(n.expression.expression);
			let indexed = false;
			let table: string | null = null;
			while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
				const name = cur.expression.name.text;
				if (name === "withIndex" || name === "withSearchIndex") indexed = true;
				if (name === "query" && /(^|\.)db$/.test(cur.expression.expression.getText(sf))) {
					const a = cur.arguments[0];
					table = a && ts.isStringLiteralLike(a) ? a.text : null;
					break;
				}
				cur = unwrap(cur.expression.expression);
			}
			if (table !== null && !indexed) {
				let fn = "<top>";
				let underMasterBranch = false;
				for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
					if (ts.isIfStatement(p) && p.expression.getText(sf) === "reach.isMaster && reach.orgSlug === null") {
						// only the THEN arm is the master branch
						let child: ts.Node = n;
						while (child.parent !== p) child = child.parent;
						if (child === p.thenStatement) underMasterBranch = true;
					}
					if (ts.isFunctionDeclaration(p) && p.name) {
						fn = p.name.text;
						break;
					}
				}
				out.push({ fn, table, underMasterBranch });
			}
		}
		ts.forEachChild(n, visit);
	};
	visit(sf);
	return out;
}

describe("send path: no undeclared whole-table read in convex/messages.ts", () => {
	const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../messages.ts");
	const reads = bareReadsOf(file).filter(
		(r) => r.table === "profiles" || r.table === "client_org_mapping",
	);

	test("sendMessageCore reads whole tables only inside the internal-master broadcast branch", () => {
		const core = reads.filter((r) => r.fn === "sendMessageCore");
		expect(core.filter((r) => !r.underMasterBranch)).toEqual([]);
		expect(core.map((r) => r.table).sort()).toEqual(["client_org_mapping", "profiles"]);
	});

	test("requireSeatSenderNotForeign reads no whole `profiles` table: one declared client_org_mapping read", () => {
		const seat = reads.filter((r) => r.fn === "requireSeatSenderNotForeign");
		expect(seat.map((r) => r.table)).toEqual(["client_org_mapping"]);
	});

	test("the only other whole-table `profiles` read is the pre-backfill fallback, reached only while the marker is absent", () => {
		const fallback = reads.filter((r) => r.fn === "readEveryProfileUntilBackfilled");
		expect(fallback.map((r) => r.table)).toEqual(["profiles"]);
		const src = fs.readFileSync(file, "utf8");
		// declaration + exactly one call, in the arm the marker check does not take
		expect(src.match(/readEveryProfileUntilBackfilled\(/g)).toHaveLength(2);
		expect(src).toMatch(
			/if \(await profileIdBackfillComplete\(ctx\.db\)\) \{[^]*?\} else \{\s*const profiles = await readEveryProfileUntilBackfilled\(ctx\);/,
		);
	});

	test("no other function of the file reads profiles or client_org_mapping unindexed", () => {
		const declared = [
			"sendMessageCore",
			"requireSeatSenderNotForeign",
			"readEveryProfileUntilBackfilled",
		];
		const other = reads.filter((r) => !declared.includes(r.fn));
		expect(other).toEqual([]);
	});
});
