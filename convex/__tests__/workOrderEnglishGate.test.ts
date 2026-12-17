/// <reference types="vite/client" />
//
// The server refuses a work order whose prose is not English, for the fleet/operator
// organisation only (task k176hj04wwnpv5shn5x61dw93s8cepdh). One server-side gate on
// `tasks:create` and `missions:create` covers every station with no hook distribution.
//
//   MUST_BLOCK  a French title, a French description, a French mission brief / name /
//               description, an override whose reason is too short
//   MUST_PASS   English orders, an English order naming a French document, the override
//               marker, `tasks:update` (not gated), a CLIENT organisation's member writing
//               French (a product decision: Cloud clients write in their own language),
//               a short ID-heavy English title
//
// Fictitious identifiers only.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { seedRosterAgent } from "../../tests/fixtures/rosterAgent";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { mintAgentSecret, actingWith } from "../../tests/lib/seedFleetAgents";
import { seedRosterAgents } from "../../tests/lib/seedRosterAgents";
import { api } from "../_generated/api";
import schema from "../schema";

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

const SERVICE = process.env.CLERK_SERVICE_ACCOUNT_USER_ID as string;
const OPERATOR_ID = testClerkOrgId("test-operator-org");
const CLIENT = "french-client-org";
const SEAT = "seat-x";

let t: T;
let clientSecret: string;
beforeEach(async () => {
	vi.useFakeTimers();
	t = createT();
	await t.run(async (ctx) => {
		await ctx.db.insert("taskClosureConfig", {
			key: "billableProjects",
			value: [],
			updatedAt: 0,
		});
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: "test-operator-org",
			clerkOrgId: OPERATOR_ID,
			allowedOrchestrators: ["sigma", SEAT],
			scopes: [],
			displayName: "operator",
			isActive: true,
			createdAt: 1,
			orgKind: "operator" as const,
		});
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: CLIENT,
			clerkOrgId: testClerkOrgId(CLIENT),
			allowedOrchestrators: [SEAT],
			scopes: ["view-own-tasks", "view-own-missions"],
			displayName: CLIENT,
			isActive: true,
			createdAt: 1,
		});
		await seedRosterAgent(ctx, CLIENT, SEAT);
	});
	await seedRosterAgents(t);
	clientSecret = await mintAgentSecret(t, CLIENT, SEAT);
});
afterEach(() => {
	vi.useRealTimers();
});

const service = () => t.withIdentity({ subject: SERVICE });
const clientMember = () =>
	t.withIdentity({
		subject: `user-${CLIENT}`,
		organizationId: CLIENT,
		org_id: testClerkOrgId(CLIENT),
		org_role: "org:editor",
	} as Parameters<T["withIdentity"]>[0]);

const task = (title: string, description?: string) => ({
	title,
	...(description !== undefined ? { description } : {}),
	project: "p",
	assignedTo: "sigma",
	priority: "medium" as const,
	status: "todo" as const,
	createdBy: "sigma",
});
const mission = (fields: {
	name?: string;
	description?: string;
	brief?: string;
}) => ({
	name: fields.name ?? "Fleet mission",
	...(fields.description !== undefined
		? { description: fields.description }
		: {}),
	...(fields.brief !== undefined ? { brief: fields.brief } : {}),
	project: "p",
	priority: "medium" as const,
	status: "execute" as const,
	pilot: "sigma",
	createdBy: "sigma",
	agents: [],
});
const taskCount = () =>
	t.run(async (ctx) => (await ctx.db.query("tasks").collect()).length);
const missionCount = () =>
	t.run(async (ctx) => (await ctx.db.query("missions").collect()).length);

describe("MUST_BLOCK: the fleet's own work order is not English", () => {
	test("French title + English description (origin: task k176hj04wwnpv5shn5x61dw93s8cepdh)", async () => {
		await expect(
			service().mutation(
				api.tasks.create,
				task(
					"Corriger le bug de connexion sur la page d'accueil",
					"Fix the login redirect so that the session cookie is kept after the callback.",
				) as never,
			),
		).rejects.toThrow(
			/WORK_ORDER_NOT_ENGLISH[\s\S]*title[\s\S]*allow-non-english/,
		);
		expect(await taskCount()).toBe(0);
	});

	test("English title + French description (origin: task k176hj04wwnpv5shn5x61dw93s8cepdh)", async () => {
		await expect(
			service().mutation(
				api.tasks.create,
				task(
					"Fix the login redirect",
					"Il faut corriger la redirection après la connexion et vérifier que le cookie de session est conservé.",
				) as never,
			),
		).rejects.toThrow(/WORK_ORDER_NOT_ENGLISH[\s\S]*description/);
		expect(await taskCount()).toBe(0);
	});

	test("a three-word French title is refused (origin: task k176hj04wwnpv5shn5x61dw93s8cepdh, the brief's own floor requirement)", async () => {
		await expect(
			service().mutation(api.tasks.create, task("Corriger le bug") as never),
		).rejects.toThrow(/WORK_ORDER_NOT_ENGLISH/);
	});

	test("mission with a French brief (origin: task k176hj04wwnpv5shn5x61dw93s8cepdh)", async () => {
		await expect(
			service().mutation(
				api.missions.create,
				mission({
					brief:
						"Cette mission vise à migrer les données des clients vers la nouvelle plateforme avant la fin du mois.",
				}) as never,
			),
		).rejects.toThrow(/WORK_ORDER_NOT_ENGLISH[\s\S]*brief/);
		expect(await missionCount()).toBe(0);
	});

	test("mission with a French description (origin: task k176hj04wwnpv5shn5x61dw93s8cepdh)", async () => {
		await expect(
			service().mutation(
				api.missions.create,
				mission({
					description:
						"Mettre en place la sauvegarde des fichiers pour tous les utilisateurs de la société.",
				}) as never,
			),
		).rejects.toThrow(/WORK_ORDER_NOT_ENGLISH[\s\S]*description/);
	});

	test("mission with a French name (origin: task k176hj04wwnpv5shn5x61dw93s8cepdh)", async () => {
		await expect(
			service().mutation(
				api.missions.create,
				mission({
					name: "Migration des données vers la nouvelle plateforme",
				}) as never,
			),
		).rejects.toThrow(/WORK_ORDER_NOT_ENGLISH[\s\S]*name/);
	});

	test("an override whose reason is under 10 characters does not excuse (origin: task k176hj04wwnpv5shn5x61dw93s8cepdh)", async () => {
		await expect(
			service().mutation(
				api.tasks.create,
				task(
					"Fix the login redirect",
					"Il faut corriger la redirection après la connexion. // allow-non-english: short",
				) as never,
			),
		).rejects.toThrow(/WORK_ORDER_NOT_ENGLISH/);
	});
});

describe("MUST_BLOCK: a real French title is not split by its own punctuation", () => {
	test("« [DOCTRINE-FIX] Corriger LEGIARTI art. 1792 dans CLAUDE.md Thémis §B » is refused (origin: task k170davrzpbq9bxbwzspaa6kth88wqce, Eta REVISE comment 7552858612)", async () => {
		await expect(
			service().mutation(
				api.tasks.create,
				task(
					"[DOCTRINE-FIX] Corriger LEGIARTI art. 1792 dans CLAUDE.md Thémis §B",
				) as never,
			),
		).rejects.toThrow(/WORK_ORDER_NOT_ENGLISH/);
	});
});

describe("MUST_PASS: the roster's own names are never foreign evidence", () => {
	test("« Thémis hands off to Asclépios » with both seeded as roster agents is accepted (origin: Eta comment 7552858612 and the operator roster)", async () => {
		await t.run(async (ctx) => {
			await seedRosterAgent(ctx, "test-operator-org", "Thémis");
			await seedRosterAgent(ctx, "test-operator-org", "Asclépios");
		});
		const id = await service().mutation(
			api.tasks.create,
			task("Thémis hands off to Asclépios") as never,
		);
		expect(id).toBeTruthy();
	});

	test("the exemption is derived from the roster, not typed: an accented name that is NOT on it still counts (origin: Eta comment 7552858612)", async () => {
		await t.run(async (ctx) => {
			await seedRosterAgent(ctx, "test-operator-org", "Thémis");
		});
		await expect(
			service().mutation(
				api.tasks.create,
				task("Thémis, Asclépios and Ménandre hand off") as never,
			),
		).rejects.toThrow(/WORK_ORDER_NOT_ENGLISH/);
	});
});

describe("MUST_PASS: nothing that is English, or not the fleet's, is refused", () => {
	test("a fully English task (origin: task k176hj04wwnpv5shn5x61dw93s8cepdh)", async () => {
		const id = await service().mutation(
			api.tasks.create,
			task(
				"Add the English-only gate to the work order doors",
				"The server refuses a create_task whose title or description is not English, and names the field.",
			) as never,
		);
		expect(id).toBeTruthy();
	});

	test("an English mission (origin: task k176hj04wwnpv5shn5x61dw93s8cepdh)", async () => {
		const id = await service().mutation(
			api.missions.create,
			mission({
				description:
					"Migrate the customer data to the new platform before the end of the month.",
				brief:
					"The goal of this mission is to move every record, and to verify the counts afterwards.",
			}) as never,
		);
		expect(id).toBeTruthy();
	});

	test("an English order naming a French document in quotes and in a path (origin: task k176hj04wwnpv5shn5x61dw93s8cepdh)", async () => {
		const id = await service().mutation(
			api.tasks.create,
			task(
				'Translate "Cahier des charges de la plateforme" into English',
				"Source: docs/fr/cahier-des-charges-de-la-plateforme.md, see « Mise à jour des données » and https://example.org/fr/mise-à-jour for the original.",
			) as never,
		);
		expect(id).toBeTruthy();
	});

	test("the override marker carries a French description verbatim (origin: task k176hj04wwnpv5shn5x61dw93s8cepdh)", async () => {
		const id = await service().mutation(
			api.tasks.create,
			task(
				"Archive the client's request",
				"Il faut corriger la redirection après la connexion et vérifier le cookie. // allow-non-english: client brief quoted verbatim",
			) as never,
		);
		expect(id).toBeTruthy();
	});

	test("a short ID-heavy English title (origin: task k176hj04wwnpv5shn5x61dw93s8cepdh, id and path shapes of repo PR #1869)", async () => {
		const id = await service().mutation(
			api.tasks.create,
			task(
				"Review PR #1869 convex/lib/auth.ts k173gje7f9rmxds9j2rzj85vc58kagx9",
			) as never,
		);
		expect(id).toBeTruthy();
	});

	test("a one-word title is never judged (origin: repo fixture title 'Task' in convex/__tests__)", async () => {
		const id = await service().mutation(
			api.tasks.create,
			task("Task") as never,
		);
		expect(id).toBeTruthy();
	});

	test("tasks:update to French text is not gated (origin: task k176hj04wwnpv5shn5x61dw93s8cepdh, scope: create only)", async () => {
		const id = await service().mutation(
			api.tasks.create,
			task("Fix the login redirect") as never,
		);
		await service().mutation(api.tasks.update, {
			taskId: id,
			callerOrchestrator: "sigma",
			title: "Corriger le bug de connexion sur la page d'accueil",
			description: "Il faut corriger la redirection après la connexion.",
		} as never);
		const row = await t.run((ctx) => ctx.db.get(id));
		expect(row?.title).toBe(
			"Corriger le bug de connexion sur la page d'accueil",
		);
	});

	test("a client-org member creating a French task is ACCEPTED (tenant boundary, task k176hj04wwnpv5shn5x61dw93s8cepdh)", async () => {
		const id = await actingWith(clientMember(), clientSecret, /./).mutation(api.tasks.create, {
			title: "Corriger le bug de connexion sur la page d'accueil",
			description: "Il faut corriger la redirection après la connexion.",
			project: "p",
			assignedTo: SEAT,
			priority: "medium" as const,
			status: "todo" as const,
			createdBy: SEAT,
		} as never);
		const row = await t.run((ctx) => ctx.db.get(id));
		expect(row?.title).toBe(
			"Corriger le bug de connexion sur la page d'accueil",
		);
	});

	test("a client-org member creating a French mission is ACCEPTED (tenant boundary, task k176hj04wwnpv5shn5x61dw93s8cepdh)", async () => {
		const id = await clientMember().mutation(api.missions.create, {
			...mission({
				name: "Migration des données vers la nouvelle plateforme",
				brief:
					"Cette mission vise à migrer les données des clients vers la nouvelle plateforme.",
			}),
			pilot: SEAT,
			createdBy: SEAT,
		} as never);
		expect(id).toBeTruthy();
	});
});
