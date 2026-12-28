/// <reference types="vite/client" />
//
// writeScopeCoverage: the suite fails on its OWN missing coverage (task
// k178wah61pt890dwj10xsesxj98dh9fb). For every table whose read path enforces an
// isolation key (deriveTenantTables over convex/schema.ts), the write path must be pinned
// by four poles, W1 derives / W2 foreign / W3 refuse / W4 master, or the table is
// explicitly exempt or pending. This file reads the manifest and the test files' text; it
// writes nothing.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { deriveTenantTables } from "../migrations/tenantOrgIdInvariant";
import schema from "../schema";
import {
	type CoverageEntry,
	type PoleTitles,
	WRITE_SCOPE_COVERAGE,
} from "./writeScopeCoverage.manifest";

const HERE = dirname(fileURLToPath(import.meta.url));
const POLES = ["W1", "W2", "W3", "W4"] as const;
const POLE_TAG: Record<(typeof POLES)[number], string> = {
	W1: "W1 derives",
	W2: "W2 foreign",
	W3: "W3 refuse",
	W4: "W4 master",
};
const TASK = "k178wah61pt890dwj10xsesxj98dh9fb";

type Tables = Parameters<typeof deriveTenantTables>[0];

function coverageProblems(
	derived: readonly string[],
	manifest: Record<string, CoverageEntry>,
	readFile: (path: string) => string | null,
): { problems: string[]; pending: string[] } {
	const problems: string[] = [];
	const pending: string[] = [];
	const derivedSet = new Set(derived);
	for (const table of derived) {
		const entry = manifest[table];
		if (entry === undefined) {
			problems.push(
				`${table}: tenant-scoped table has no write-scope coverage entry`,
			);
			continue;
		}
		if ("exempt" in entry) {
			if (entry.exempt.trim().length < 15) {
				problems.push(`${table}: exempt reason is under 15 characters`);
			}
			continue;
		}
		if ("pending" in entry) {
			if (!entry.pending.startsWith(`${TASK} - `)) {
				problems.push(
					`${table}: pending must start with "${TASK} - <what is missing>"`,
				);
			} else {
				pending.push(`${table}: ${entry.pending}`);
			}
			continue;
		}
		const text = readFile(entry.file);
		if (text === null) {
			problems.push(`${table}: test file ${entry.file} does not exist`);
			continue;
		}
		const masterOnly = "masterOnly" in entry;
		if (masterOnly && entry.masterOnly.trim().length < 15) {
			problems.push(`${table}: masterOnly reason is under 15 characters`);
		}
		for (const pole of POLES) {
			// A master-only door has no scoped writer, so there is no W1 to pin.
			if (masterOnly && pole === "W1") continue;
			const title = (entry.poles as Partial<PoleTitles>)[pole];
			if (typeof title !== "string" || !title.includes(POLE_TAG[pole])) {
				problems.push(
					`${table}: ${pole} title must contain the tag "${POLE_TAG[pole]}"`,
				);
				continue;
			}
			const quoted = [`"${title}"`, `'${title}'`, `\`${title}\``];
			const declared = new RegExp(
				`(?<![\\w.])(?:test|it)\\(\\s*(?:${quoted
					.map((q) => q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
					.join("|")})`,
			);
			if (!declared.test(text)) {
				problems.push(
					`${table}: ${pole} title "${title}" is not a running test() title in ${entry.file}`,
				);
			}
		}
	}
	for (const table of Object.keys(manifest)) {
		if (!derivedSet.has(table)) {
			problems.push(
				`${table}: manifest entry names a table that is not tenant-scoped in schema.ts (stale)`,
			);
		}
	}
	return { problems, pending };
}

const readFromDisk = (file: string): string | null => {
	const path = join(HERE, file);
	return existsSync(path) ? readFileSync(path, "utf8") : null;
};

const DERIVED = deriveTenantTables(schema.tables as unknown as Tables).map(
	(t) => t.table,
);

describe("write-scope coverage manifest", () => {
	test("derived tenant tables (enumeration)", () => {
		console.log(
			`DERIVED_TENANT_TABLES ${DERIVED.length}\n${DERIVED.join("\n")}`,
		);
		expect(DERIVED.length).toBeGreaterThan(0);
	});

	test("every derived table is covered, exempt or pending; no stale entry; every pole title exists", () => {
		const { problems, pending } = coverageProblems(
			DERIVED,
			WRITE_SCOPE_COVERAGE,
			readFromDisk,
		);
		if (pending.length > 0) {
			console.warn(
				`WRITE_SCOPE_PENDING ${pending.length} of ${DERIVED.length} tables:\n${pending.join("\n")}`,
			);
		}
		expect(problems).toEqual([]);
	});

	test("the checker is not vacuous: it names a missing table, a missing title and a stale entry", () => {
		const titles: PoleTitles = {
			W1: "W1 derives a",
			W2: "W2 foreign a",
			W3: "W3 refuse a",
			W4: "W4 master a",
		};
		const file = `test("W1 derives a", () => {}); test("W2 foreign a", () => {}); test("W4 master a", () => {}); test.skip("W3 refuse a", () => {});`;
		const { problems } = coverageProblems(
			["alpha", "beta"],
			{ alpha: { file: "x.test.ts", poles: titles }, ghost: { exempt: "x" } },
			() => file,
		);
		expect(problems).toEqual([
			'alpha: W3 title "W3 refuse a" is not a running test() title in x.test.ts',
			"beta: tenant-scoped table has no write-scope coverage entry",
			"ghost: manifest entry names a table that is not tenant-scoped in schema.ts (stale)",
		]);
	});
});
