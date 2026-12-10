import {
	clerkMembershipEvent,
	validateMasterBearer,
	verifySvixWebhook,
} from "@vantageos/cloud-identity";
import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { httpAction } from "./_generated/server";
import { isKillSwitchActive } from "./errorMonitorKillSwitch";
import { prTouchesDeployableConvex } from "./githubDeployGate";

// The orchestrator field in githubRepoMapping is stored as plain string.
// We cast it to the union type expected by missions/tasks at runtime —
// validation errors will surface as 500s from the try/catch blocks below.
type CreatorLiteral =
	| "pi"
	| "tau"
	| "phi"
	| "sigma"
	| "omega"
	| "zeta"
	| "eta"
	| "system";

// Open string: assignees are DATA (roster / reviewer config), never a closed
// list of names in routing code.
type AssigneeLiteral = string;

const http = httpRouter();

http.route({
	path: "/github/webhook",
	method: "POST",
	handler: httpAction(async (ctx, request) => {
		// Always read body as text first (can only consume once)
		const body = await request.text();

		// 1. Verify the HMAC signature. FAIL CLOSED: a deployment without the
		// secret refuses every delivery (never processes an unverifiable payload).
		const secret = process.env.GITHUB_WEBHOOK_SECRET;
		if (!secret) {
			console.error(
				"[githubWebhook] GITHUB_WEBHOOK_SECRET is not set — refusing delivery",
			);
			return new Response("Server misconfiguration", { status: 503 });
		}
		const signature = request.headers.get("x-hub-signature-256");
		if (!signature) {
			return new Response("Invalid signature", { status: 401 });
		}
		const encoder = new TextEncoder();
		const key = await crypto.subtle.importKey(
			"raw",
			encoder.encode(secret),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
		const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
		const expected =
			"sha256=" +
			Array.from(new Uint8Array(sig))
				.map((b) => b.toString(16).padStart(2, "0"))
				.join("");
		if (!(await timingSafeEqualHttp(signature, expected))) {
			return new Response("Invalid signature", { status: 401 });
		}

		// 2. Parse payload
		let payload: Record<string, unknown>;
		try {
			payload = JSON.parse(body) as Record<string, unknown>;
		} catch {
			return new Response("Invalid JSON", { status: 400 });
		}

		// 3. Get event type
		const eventType = request.headers.get("x-github-event");
		const action = payload.action;

		// 3b. GitHub App `installation` lifecycle (HMAC-verified above). A deleted or
		// suspended installation withdraws the proof behind its owner bindings.
		if (eventType === "installation") {
			const installation = payload.installation as Record<string, unknown> | undefined;
			const installationId = installation?.id;
			if (
				typeof installationId === "number" &&
				(action === "deleted" || action === "suspend")
			) {
				const n = await ctx.runMutation(internal.githubOwnerBinding.deactivateInstallation, {
					installationId,
				});
				return new Response(`OK - installation ${String(action)}, ${n} binding(s) deactivated`, {
					status: 200,
				});
			}
			// `unsuspend` deliberately does NOT reactivate bindings. The event carries
			// only an installation id: while suspended the account may have been
			// renamed, transferred or re-owned, and the proof (a GitHub user who can
			// see the installation, checked at bind time) was not re-taken. Re-binding
			// is one self-serve step; a silent reactivation would restore routing on
			// an unverified claim, so the safer option is chosen.
			return new Response("OK - installation event ignored", { status: 200 });
		}

		// 4. Get repo mapping
		const repoFullName = (payload.repository as Record<string, unknown> | undefined)?.full_name as string | undefined;
		console.log("Webhook repo:", JSON.stringify(repoFullName), "eventType:", eventType, "action:", action);
		if (!repoFullName) {
			return new Response("OK - no repo", { status: 200 });
		}

		const mapping = await ctx.runQuery(internal.githubRepoMapping.getByRepoInternal, {
			repo: repoFullName,
		});
		console.log("Mapping result:", JSON.stringify(mapping));
		if (!mapping || !mapping.active) {
			return new Response("OK - unmapped repo", { status: 200 });
		}
		// An out-of-scope repo has no owner: its events route nowhere.
		if (mapping.orchestrator === undefined || mapping.outOfScope !== undefined) {
			return new Response("OK - repo out of scope", { status: 200 });
		}
		const mappedOrchestrator: string = mapping.orchestrator;

		// An org-owned mapping routes only while its GitHub-owner binding is active
		// (deleted/suspended installation or deactivated binding = no routing).
		if (!(await ctx.runQuery(internal.githubOwnerBinding.repoRoutable, { repo: repoFullName }))) {
			return new Response("OK - unproven repo mapping", { status: 200 });
		}

		// 4b. Delivery idempotency. The provider sends `x-github-delivery` (a GUID) on
		// EVERY webhook delivery and reuses it on a redelivery. A signed request
		// without it did not come from the provider's delivery pipeline: refuse it
		// (400) rather than process it with no dedup. This runs AFTER the signature
		// check, so an unsigned caller still gets 401 and never touches the ledger.
		// The claim itself is NOT taken here: each creating mutation below takes it
		// as the first write of its own transaction (`delivery: stepClaim(...)`), so
		// the claim and the row it guards commit together or not at all.
		const deliveryId = request.headers.get("x-github-delivery")?.trim();
		if (!deliveryId) {
			return new Response("Missing x-github-delivery", { status: 400 });
		}
		const stepClaim = (step: string) => ({
			deliveryId,
			step,
			repo: repoFullName,
			eventType: eventType ?? "unknown",
		});

		const orchestrator = mappedOrchestrator as CreatorLiteral;
		const orchestratorAssignee = mappedOrchestrator as AssigneeLiteral;
		const project = mapping.project;

		// REVIEWER_UNRESOLVED surfacing: system message to each coordinator in
		// taskClosureConfig "reviewCoordinators"; with none configured, console.error
		// only (no hardcoded channel).
		const notifyReviewerUnresolved = async (subject: string): Promise<void> => {
			const text = `REVIEWER_UNRESOLVED: no usable reviewer for ${subject} (none configured, or the reviewer is the repo's own orchestrator). No review task was created. Set githubRepoMapping.reviewer or taskClosureConfig reviewerDefault.`;
			const coordinators = await ctx.runQuery(internal.reviewRouting.coordinators, {});
			if (coordinators.length === 0) {
				console.error(text);
				return;
			}
			for (const channel of coordinators) {
				await ctx.runMutation(internal.messages.sendMessageDelivery, {
					delivery: stepClaim(`reviewer-unresolved:${subject}:${channel}`),
					from: "system",
					channel,
					content: text,
				});
			}
		};

		// 5. Handle events

		// Helper: extract issue fields for upsert
		const extractIssueFields = (issue: Record<string, unknown>, status: "open" | "closed") => ({
			repo: repoFullName,
			issueNumber: issue.number as number,
			title: issue.title as string,
			body: (issue.body as string | null || "") as string,
			htmlUrl: issue.html_url as string,
			labels: ((issue.labels as Array<Record<string, unknown>>) || []).map((l) => l.name as string),
			status,
			githubCreatedAt: new Date(issue.created_at as string).getTime(),
			githubUpdatedAt: new Date(issue.updated_at as string).getTime(),
		});

		// --- New issue opened ---
		if (eventType === "issues" && action === "opened") {
			const issue = payload.issue as Record<string, unknown>;

			// 1. Upsert issue record
			await ctx.runMutation(internal.issues.upsertFromGitHub, extractIssueFields(issue, "open"));

			// 2. Determine priority from labels
			const isUrgent = (issue.labels as Array<Record<string, unknown>>)?.some(
				(l) =>
					(l.name as string).toLowerCase().includes("urgent") ||
					(l.name as string).toLowerCase().includes("p0"),
			);
			const priority = isUrgent ? ("urgent" as const) : ("high" as const);

			// 3. Load default mission template
			const template = await ctx.runQuery(internal.missionTemplates.getByNameInternal, {
				name: "issue-resolution-v3",
			});

			// 4. Guard: no template or empty steps — notify and exit
			if (template === null || template.steps.length === 0) {
				await ctx.runMutation(internal.messages.sendMessageDelivery, {
					delivery: stepClaim("no-template-notice"),
					from: "system",
					channel: orchestrator,
					content: `[GitHub] New issue #${issue.number as number}: ${issue.title as string} — template issue-resolution-v3 not found, no mission created. ${issue.html_url as string}`,
				});
				return new Response("OK - no template", { status: 200 });
			}

			// D90 hardening — kill-switch guard at the webhook IRP-cascade layer.
			// Day 91 issue #632 fired despite AUTO_IRP_PAUSED=true because the
			// webhook handler created the 14-task cascade unconditionally once a
			// GH issue existed (even from manual `gh issue create` or external).
			// For [Auto]-prefixed issues (created by the auto-IRP bot itself),
			// honor the kill-switch and skip mission + cascade creation entirely.
			if (
				isKillSwitchActive() &&
				(issue.title as string).startsWith("[Auto]")
			) {
				console.log(
					`[webhook.issues.opened] Skipped IRP cascade for #${issue.number as number} — AUTO_IRP_PAUSED=true and title is [Auto]-prefixed.`,
				);
				return new Response("OK - kill-switch active", { status: 200 });
			}

			// 5. Idempotency: skip if mission already exists for this issue
			const existingMissions = await ctx.runQuery(internal.missions.listForWebhook, {
				project,
				limit: 200,
			});
			const missionName = `Fix #${issue.number as number} — ${issue.title as string}`.slice(0, 100);
			const issuePattern = new RegExp(`#${issue.number as number}\\b`);
			const cascadeTitlePrefix = `[#${issue.number as number}]`;
			const alreadyExists = existingMissions.some((m) =>
				m.name ? issuePattern.test(m.name) : false
			);
			if (alreadyExists) {
				return new Response("OK - mission exists", { status: 200 });
			}

			// 5b. Day 98 (k173yr5n1) Mechanism (b) — multi-issue collapse.
			// If any open Sigma-class task already references #N in its
			// description AND that task is NOT itself a cascade task (title
			// would start with `[#N]`), the issue is covered by an existing
			// bundled fix (e.g. Cat A k17e611z4 = "close issues #655, #644,
			// #643, #642"). Spawn a single [Bridge] task instead of the full
			// T0..T(N-1) cascade.
			const openTasksRaw = await ctx.runQuery(internal.tasks.listForWebhook, {
				status: ["todo", "in_progress", "review", "blocked"],
				assignedTo: orchestrator,
				limit: 200,
				fields: "full",
			});
			// fields="full" guarantees Doc<"tasks"> shape at runtime; the return
			// validator is omitted on api.tasks.list (see comment there) so we
			// narrow here.
			const openTasks = openTasksRaw as unknown as Doc<"tasks">[];
			const coveringTask = openTasks.find((t) => {
				if (!t.description) return false;
				if (!issuePattern.test(t.description)) return false;
				if (t.title.startsWith(cascadeTitlePrefix)) return false;
				return true;
			});
			if (coveringTask) {
				await ctx.runMutation(internal.tasks.createForWebhookDelivery, {
					delivery: stepClaim("bridge-covered"),
					title: `[Bridge #${issue.number as number}] covered by task ${coveringTask._id}`,
					description: `New GitHub issue #${issue.number as number} "${issue.title as string}" detected by webhook. Existing open task ${coveringTask._id} ("${coveringTask.title}") already references this issue in its scope — no T0..T(N-1) cascade spawned (Day 98 multi-issue collapse).\n\nWhen the covering task closes, manually verify this issue is resolved + close on GitHub. The auto-resolver (Mechanism c) will cascade-close this Bridge once the covering task is done AND the GH issue is closed.\n\nIssue: ${issue.html_url as string}\nIssue author: @${(issue.user as Record<string, unknown>).login as string}\nRepo: ${repoFullName}`,
					assignedTo: orchestratorAssignee,
					project,
					priority,
					status: "todo",
					createdBy: "system",
					tags: ["github", "irp", "bridge", "day-98-collapse"],
				});
				console.log(
					`[webhook.issues.opened] Day 98 multi-issue collapse — Bridge task for #${issue.number as number} covered by ${coveringTask._id}; cascade skipped.`,
				);
				return new Response("OK - bridged to existing task", { status: 200 });
			}

			// 6. Create mission + tasks (must succeed before any notifications)
			let missionId: Id<"missions">;
			try {
				console.log(`Creating mission for issue #${issue.number as number}`);
				const createdMissionId = await ctx.runMutation(
					internal.missions.createForWebhookDelivery,
					{
						delivery: stepClaim("mission"),
						name: missionName,
						project,
						pilot: orchestrator,
						priority,
						createdBy: "system",
						agents: [mappedOrchestrator],
						status: "execute",
					},
				);
				if (createdMissionId === null) {
					// A concurrent or earlier delivery already claimed the mission step.
					return new Response("OK - duplicate delivery", { status: 200 });
				}
				missionId = createdMissionId;
				console.log("Mission created:", missionId);

				// 7. Create tasks from template steps (T0-based numbering)
				for (let i = 0; i < template.steps.length; i++) {
					const step = template.steps[i];
					const isLastStep = i === template.steps.length - 1;
					// The last step is the review step: its assignee is the configured
					// reviewer (liveness-aware), never a constant.
					let assignee: AssigneeLiteral = orchestratorAssignee;
					if (isLastStep) {
						const reviewer = await ctx.runQuery(internal.reviewRouting.resolveForRepo, {
							repo: repoFullName,
						});
						if (reviewer === null) {
							// REVIEWER_UNRESOLVED: no review step is created on the author.
							await notifyReviewerUnresolved(
								`${repoFullName} issue #${issue.number as number} (review step T${i})`,
							);
							continue;
						}
						assignee = reviewer;
					}

					await ctx.runMutation(internal.tasks.createForWebhookDelivery, {
						delivery: stepClaim(`cascade-task-${i}`),
						title: `[#${issue.number as number}] T${i} — ${step.title}`,
						description: `${step.description}\n\nIssue: ${issue.html_url as string}\nIssue author: @${(issue.user as Record<string, unknown>).login as string}\nRepo: ${repoFullName}`,
						assignedTo: assignee,
						project,
						priority,
						status: "todo",
						createdBy: "system",
						missionId,
						tags: [...(step.tags ?? []), "github", "irp"],
					});
				}

				// 7b. If this issue was auto-created by the error monitor ([Auto] prefix),
				//     link the IRP mission back to the errorLog so the auto-resolver can
				//     cascade-close it when the error goes quiet.
				if ((issue.title as string).startsWith("[Auto]")) {
					await ctx.runMutation(
						internal.errorMonitor.linkIrpMissionByIssueNumber,
						{
							issueNumber: issue.number as number,
							githubRepo: repoFullName,
							missionId,
						},
					);
				}
			} catch (error) {
				console.error("Mission creation failed:", error);
				return new Response(
					`Mission creation failed: ${error instanceof Error ? error.message : String(error)}`,
					{ status: 500 },
				);
			}

			// 8. Post GitHub acknowledgment comment (T0) — AFTER mission is confirmed created
			const githubToken = process.env.GITHUB_TOKEN;
			if (githubToken) {
				const [owner, repo] = repoFullName.split("/");
				await fetch(
					`https://api.github.com/repos/${owner}/${repo}/issues/${issue.number as number}/comments`,
					{
						method: "POST",
						headers: {
							Authorization: `Bearer ${githubToken}`,
							"Content-Type": "application/json",
							Accept: "application/vnd.github.v3+json",
						},
						body: JSON.stringify({
							body: `Investigating — assigned to \`${orchestrator}\` (AI orchestrator). Mission created with resolution protocol.\n\nOrchestrator: ${orchestrator.charAt(0).toUpperCase() + orchestrator.slice(1)} — VantageOS Team | ${new Date().toISOString().split("T")[0]}`,
						}),
					},
				);
			}

			// 9. Notify orchestrator after mission is fully built
			await ctx.runMutation(internal.messages.sendMessageDelivery, {
				delivery: stepClaim("issue-opened-notice"),
				from: "system",
				channel: orchestrator,
				content: `[GitHub] New issue #${issue.number as number}: ${issue.title as string}. Mission created with ${template.steps.length} IRP tasks (T0-T${template.steps.length - 1}). Last task assigned to Eta for review. ${issue.html_url as string}`,
			});
		}

		// --- Issue edited ---
		if (eventType === "issues" && action === "edited") {
			const issue = payload.issue as Record<string, unknown>;
			const status = issue.state === "closed" ? "closed" : "open";
			await ctx.runMutation(internal.issues.upsertFromGitHub, extractIssueFields(issue, status));
		}

		// --- Issue labeled ---
		if (eventType === "issues" && action === "labeled") {
			const issue = payload.issue as Record<string, unknown>;
			const label = payload.label as Record<string, unknown> | undefined;
			const status = issue.state === "closed" ? "closed" : "open";
			await ctx.runMutation(internal.issues.upsertFromGitHub, extractIssueFields(issue, status));

			// Existing behavior: notify on urgent/p0 labels
			if (
				(label?.name as string | undefined)?.toLowerCase().includes("urgent") ||
				(label?.name as string | undefined)?.toLowerCase().includes("p0")
			) {
				await ctx.runMutation(internal.messages.sendMessageDelivery, {
					delivery: stepClaim("issue-labeled-urgent-notice"),
					from: "system",
					channel: orchestrator,
					content: `[GitHub] Issue #${issue.number as number} labeled ${label?.name as string}: ${issue.title as string} — ${issue.html_url as string}`,
				});
			}
		}

		// --- Issue closed ---
		if (eventType === "issues" && action === "closed") {
			const issue = payload.issue as Record<string, unknown>;

			// Chain-close refusal comes BEFORE any write: an unreadable issue number
			// or repo must change nothing anywhere (no upsert, no cancel), and must
			// say which field it could not read. Never a silent skip.
			const issueNumber = (issue as Record<string, unknown> | null | undefined)?.number;
			const unreadable: string | null =
				typeof issue !== "object" || issue === null
					? "payload.issue"
					: typeof issueNumber !== "number" ||
							!Number.isInteger(issueNumber) ||
							issueNumber <= 0
						? "payload.issue.number"
						: !repoFullName.includes("/")
							? "payload.repository.full_name"
							: null;
			if (unreadable !== null) {
				const refusal = `chain-close refused: ${unreadable} unreadable`;
				console.error(`[webhook.issues.closed] ${refusal}`);
				return new Response(refusal, { status: 400 });
			}
			const closedNumber = issueNumber as number;

			await ctx.runMutation(internal.issues.upsertFromGitHub, extractIssueFields(issue, "closed"));

			// Cancel the automation chain this issue spawned on `opened` — anchored on
			// the name the opened branch gave the mission (`Fix #N — ...`), inside the
			// repo mapping's project. Only untouched automation rows are cancelled.
			const openMissions = await ctx.runQuery(internal.missions.listForWebhook, {
				project,
				status: ["brainstorm", "plan", "execute", "validate"],
				limit: 200,
			});
			const chainPattern = new RegExp(`^Fix #${closedNumber}\\b`);
			const chainMissions = openMissions.filter((m) =>
				typeof m.name === "string" ? chainPattern.test(m.name) : false,
			);
			if (chainMissions.length === 0) {
				console.log(`[webhook.issues.closed] no chain for #${closedNumber}`);
			}
			for (const m of chainMissions) {
				await ctx.runMutation(internal.issueChainClose.cancelUntouchedChain, {
					missionId: m._id,
					issueRef: `${repoFullName}#${closedNumber}`,
					reason: "github webhook issues.closed",
				});
			}
		}

		// --- Issue reopened ---
		if (eventType === "issues" && action === "reopened") {
			const issue = payload.issue as Record<string, unknown>;
			await ctx.runMutation(internal.issues.upsertFromGitHub, extractIssueFields(issue, "open"));
		}

		// --- Issue comment created ---
		if (eventType === "issue_comment" && action === "created") {
			const comment = payload.comment as Record<string, unknown>;
			const issue = payload.issue as Record<string, unknown>;

			// PR detection: GitHub fires issue_comment.created for both issues
			// AND pull requests (PRs use the issues API). If the issue object has
			// a pull_request field, this comment belongs to a PR — its lifecycle is
			// already tracked via the Deploy task / IRP mission on the parent PR.
			// Spawning a fresh 14-task IRP cascade here produced 56 stale tasks
			// across 4 PRs (Day 99 friction harvest entry 3/3, task k17e4mhfn7psyag5dd3pmt5byn88fa1m).
			// Option A: no-op for PR comments — return early before any cascade logic.
			const isPullRequestComment = !!(issue.pull_request);
			if (isPullRequestComment) {
				console.log(
					`[bridge] skipped PR comment, parent PR already tracked — issue #${issue.number as number}`,
				);
				return new Response("OK - PR comment skipped (parent PR tracked)", { status: 200 });
			}

			// Update githubUpdatedAt on the issue
			const status = issue.state === "closed" ? "closed" : "open";
			await ctx.runMutation(internal.issues.upsertFromGitHub, extractIssueFields(issue, status));

			// Ignore our own bot comments (prevent loops)
			const isOwnBot =
				(comment.user as Record<string, unknown>)?.login === "elpiarthera" ||
				(comment.user as Record<string, unknown>)?.type === "Bot" ||
				(comment.body as string | undefined)?.includes("VantageOS Team");
			if (isOwnBot) {
				return new Response("OK - own bot comment", { status: 200 });
			}

			// Notify orchestrator of every external comment
			const commentBody = (comment.body as string) || "";
			await ctx.runMutation(internal.messages.sendMessageDelivery, {
				delivery: stepClaim("comment-notice"),
				from: "system",
				channel: orchestrator,
				content: `[GitHub] New comment on #${issue.number as number} by ${(comment.user as Record<string, unknown>).login as string}: ${commentBody.slice(0, 200)}${commentBody.length > 200 ? "..." : ""} — ${comment.html_url as string}`,
			});

			// Create mention task if @elpiarthera mentioned
			if (commentBody.includes("@elpiarthera")) {
				await ctx.runMutation(internal.tasks.createForWebhookDelivery, {
					delivery: stepClaim("comment-mention-task"),
					title: `[GitHub #${issue.number as number}] Mentioned: ${issue.title as string}`,
					description: `Comment by ${(comment.user as Record<string, unknown>).login as string}: ${commentBody}\n\nURL: ${comment.html_url as string}`,
					assignedTo: orchestratorAssignee,
					project,
					priority: "high",
					status: "todo",
					createdBy: "system",
					tags: ["github", "mention"],
				});
			}

			// Day 98 F4 (k177yhgmfk1101046wcv04dbfd88c8kz) — Bridge-only for issue comments.
			// issue_comment.created on a true issue (not PR, not bot, not closed) MUST spawn
			// ONLY a [Bridge] task — never the full T0–T12 IRP cascade. The issues.opened
			// webhook is the authoritative cascade trigger; comment events are signals that
			// the issue needs attention, not independent cascade triggers.
			//
			// Rationale: before this fix, comments on existing issues (including Eta APPROVED
			// comments on associated PRs that leaked through) would spawn full 14-task cascades,
			// producing ~56 stale tasks across 4 PRs (Day 99 friction harvest).
			if (issue.state !== "closed") {
				const commentIssueNumber = issue.number as number;
				await ctx.runMutation(internal.tasks.createForWebhookDelivery, {
					delivery: stepClaim("comment-bridge-task"),
					title: `[Bridge #${commentIssueNumber}] comment on issue "${(issue.title as string).slice(0, 60)}"`,
					description: `New comment on GitHub issue #${commentIssueNumber} by ${(comment.user as Record<string, unknown>).login as string}.\n\nComment: ${commentBody.slice(0, 500)}${commentBody.length > 500 ? "..." : ""}\n\nIssue: ${issue.html_url as string}\nComment: ${comment.html_url as string}\nRepo: ${repoFullName}\n\n[Day 98 F4] Bridge task only — check if issue #${commentIssueNumber} is already covered by an existing IRP mission. If yes, close this task. If no, escalate to ${orchestrator}.`,
					assignedTo: orchestratorAssignee,
					project,
					priority: "medium",
					status: "todo",
					createdBy: "system",
					tags: ["github", "irp", "bridge", "day-98-f4-comment-only"],
				});
				console.log(
					`[webhook.issue_comment.created] Day 98 F4 Bridge-only — created Bridge task for #${commentIssueNumber} (no cascade).`,
				);
			}
		}

		// --- Issue assigned to elpiarthera ---
		if (eventType === "issues" && action === "assigned") {
			const issue = payload.issue as Record<string, unknown>;
			const assignee = payload.assignee as Record<string, unknown> | undefined;
			if (assignee?.login === "elpiarthera") {
				await ctx.runMutation(internal.tasks.createForWebhookDelivery, {
					delivery: stepClaim("assigned-task"),
					title: `[GitHub #${issue.number as number}] Assigned: ${issue.title as string}`,
					description: `Assigned to elpiarthera\n\nURL: ${issue.html_url as string}`,
					assignedTo: orchestratorAssignee,
					project,
					priority: "high",
					status: "todo",
					createdBy: "system",
					tags: ["github", "assigned"],
				});
				await ctx.runMutation(internal.messages.sendMessageDelivery, {
					delivery: stepClaim("assigned-notice"),
					from: "system",
					channel: orchestrator,
					content: `[GitHub] Assigned to you: #${issue.number as number} ${issue.title as string} — ${issue.html_url as string}`,
				});
			}
		}

		// --- Pull request opened or updated → review task for Eta ---
		if (eventType === "pull_request" && (action === "opened" || action === "synchronize")) {
			const pr = payload.pull_request as Record<string, unknown>;

			// Ignore PRs by our own bots
			if ((pr?.user as Record<string, unknown>)?.login === "elpiarthera" && (pr?.head as Record<string, unknown>)?.ref?.toString().startsWith("eta/")) {
				return new Response("OK - own bot PR", { status: 200 });
			}

			const actionLabel = action === "opened" ? "New PR" : "PR updated";

			// Create-or-update review task for Eta. Day 127 fix: dedup key is
			// (repoFullName, prNumber) — a repeat `synchronize` on the same PR
			// UPDATES the existing open review task in place instead of spawning
			// a duplicate (measured live: PR #1073 had 4 copies from 1 open + 3
			// pushes before this fix).
			// Reviewer + liveness are resolved from data inside the mutation
			// (convex/lib/reviewRouting.ts) — no assignee is passed from here.
			const reviewTaskId: Id<"tasks"> | null | "duplicate" = await ctx.runMutation(internal.tasks.createOrUpdateReviewTaskDelivery, {
				delivery: stepClaim("review-task"),
				repoFullName,
				prNumber: pr.number as number,
				prTitle: pr.title as string,
				description: `${actionLabel} by ${(pr.user as Record<string, unknown>)?.login as string ?? "unknown"}.\n\nBranch: ${(pr.head as Record<string, unknown>)?.ref as string}\nDiff: ${pr.html_url as string}/files\nURL: ${pr.html_url as string}\n\nReview required: check for bugs, conventions, test coverage, security.`,
				project,
				priority: "high",
				createdBy: "system",
				tags: ["github", "pr-review", action as string],
			});

			if (reviewTaskId === "duplicate") {
				return new Response("OK - duplicate delivery", { status: 200 });
			}
			if (reviewTaskId === null) {
				// REVIEWER_UNRESOLVED: nothing was created; say so, visibly.
				await notifyReviewerUnresolved(`${repoFullName} PR #${pr.number as number}`);
				return new Response("OK - reviewer unresolved", { status: 200 });
			}

			// Notify the reviewer the task actually landed on.
			const reviewTask = await ctx.runQuery(internal.tasks.getByIdForWebhook, {
				taskId: reviewTaskId,
			});
			await ctx.runMutation(internal.messages.sendMessageDelivery, {
				delivery: stepClaim("review-notice"),
				from: "system",
				channel: reviewTask?.assignedTo ?? orchestrator,
				content: `[GitHub] ${actionLabel}: ${repoFullName} PR #${pr.number as number} by ${(pr.user as Record<string, unknown>)?.login as string ?? "unknown"}: ${pr.title as string} — ${pr.html_url as string}`,
			});
		}

		// --- Pull request review submitted → notify pilot ---
		if (eventType === "pull_request_review" && action === "submitted") {
			const review = payload.review as Record<string, unknown>;
			const pr = payload.pull_request as Record<string, unknown>;
			const reviewState = (review.state as string || "").toUpperCase();
			const reviewer = (review.user as Record<string, unknown>)?.login as string ?? "unknown";

			// Don't notify for our own reviews
			if (reviewer === "elpiarthera") {
				return new Response("OK - own review", { status: 200 });
			}

			const reviewBody = (review.body as string || "").slice(0, 200);
			const bodySnippet = reviewBody ? ` — "${reviewBody}${(review.body as string || "").length > 200 ? "..." : ""}"` : "";

			await ctx.runMutation(internal.messages.sendMessageDelivery, {
				delivery: stepClaim("review-submitted-notice"),
				from: "system",
				channel: orchestrator,
				content: `[GitHub] PR #${pr.number as number} review: ${reviewState} by ${reviewer}${bodySnippet}. ${pr.title as string} — ${pr.html_url as string}`,
			});
		}

		// --- Pull request closed (merged or not) → close the matching [Review] task ---
		if (eventType === "pull_request" && action === "closed") {
			const pr = payload.pull_request as Record<string, unknown>;

			// Day 127 fix: close the [Review] task(s) for this PR regardless of
			// merge outcome. Merged -> review is done, superseded by the separate
			// Deploy-task flow below. Closed-without-merge -> the review no
			// longer has a purpose, so there is nothing to keep it open for
			// either. Previously the review task was NEVER closed here, and
			// corpses accumulated indefinitely (measured: ~20/28 dead reviews on
			// a real Eta queue).
			const closeNote = pr?.merged
				? `[PR-MERGED] ${pr.html_url as string}`
				: `[PR-CLOSED-NO-MERGE] ${pr.html_url as string}`;
			await ctx.runMutation(internal.tasks.closeReviewTasksForPr, {
				repoFullName,
				prNumber: pr.number as number,
				completionNote: closeNote,
				mergeCommitSha: pr?.merged
					? ((pr.merge_commit_sha as string | null | undefined) ?? undefined)
					: undefined,
			});

			if (pr?.merged) {
				// Day 102 — gate auto-deploy task on whether the PR touched any
				// convex/ file. Pure mcp-server PRs trigger a no-op convex deploy
				// (doctrine satisfied but functionally pointless), accumulating
				// dual-deploy noise (friction observed on PR #748 + #751 + #754
				// timeframe). Resolution dispatched via Pi task k1746zhr669jf14dz2zbsetre188nam6.
				//
				// We fetch the changed files list from the GitHub API (the
				// webhook payload only carries the COUNT in `changed_files`, not
				// the list). When token is unavailable or fetch fails, we default
				// to the legacy behaviour (create task) — fail-open is safer than
				// missing a real prod deploy.
				//
				// Pagination edge (Day 102 follow-up, task k1728cdf6n86svsxc8absakfgd88nbz4):
				// GitHub returns max 100 files per page. PRs with >100 changed files
				// where convex/ paths appear beyond file #100 would be mis-classified
				// as "no convex/ changes" — a fail-CLOSED bug causing missed deploys.
				//
				// Strategy: SHORT-CIRCUIT + FAIL-OPEN ON CAP.
				// • Short-circuit: return true (deploy) as soon as any convex/ path is
				//   found in page 1.
				// • If no match on page 1 AND the response length equals per_page (100),
				//   there may be more pages — fail-open: return true (deploy anyway).
				//   Rationale: the gate is designed to prevent missed deploys, not to
				//   prevent spurious deploys. Fail-open matches Eta's endorsed semantics.
				// • Only skip the deploy when page 1 has <100 files AND none match
				//   (we have the complete file list and can be certain).
				const PER_PAGE = 100;
				const prUrl = pr.url as string | undefined;
				const githubToken = process.env.GITHUB_TOKEN;
				let touchesConvex: boolean | null = null; // null = unknown
				if (prUrl && githubToken) {
					try {
						const filesRes = await fetch(
							`${prUrl}/files?per_page=${PER_PAGE}`,
							{
								headers: {
									Accept: "application/vnd.github+json",
									Authorization: `Bearer ${githubToken}`,
									"User-Agent": "vantage-peers-webhook",
								},
							},
						);
						if (filesRes.ok) {
							const files = (await filesRes.json()) as Array<{
								filename?: string;
							}>;
							const hasConvex = prTouchesDeployableConvex(
								files.map((f) => f.filename ?? ""),
							);
							if (hasConvex) {
								// Short-circuit: convex/ path found on page 1 → deploy.
								touchesConvex = true;
							} else if (files.length >= PER_PAGE) {
								// Page cap hit: more pages may exist with convex/ paths.
								// Fail-open — deploy to avoid missing a real prod change.
								console.warn(
									`[githubWebhook] PR #${pr.number as number} — page 1 cap hit (${files.length} files), possible convex/ paths on later pages — fail-open (deploy)`,
								);
								touchesConvex = null; // null → fail-open path below
							} else {
								// Complete file list (<100 files) and no convex/ match → skip.
								touchesConvex = false;
							}
						} else {
							console.warn(
								`[githubWebhook] files fetch HTTP ${filesRes.status} on PR #${pr.number as number} — fail-open (create deploy task)`,
							);
						}
					} catch (err) {
						console.warn(
							`[githubWebhook] files fetch threw on PR #${pr.number as number} — fail-open (create deploy task): ${String(err)}`,
						);
					}
				}

				// Deploy decision belongs to the coordinator's merge authorization,
				// not a separate notice — no task or message is filed here.
				// touchesConvex is only used for the diagnostic log below; the
				// deployable-path predicate itself is still load-bearing (see
				// prTouchesDeployableConvex call above).
				if (touchesConvex === false) {
					console.log(
						`[githubWebhook] PR #${pr.number as number} merged — no convex/ changes`,
					);
				} else {
					console.log(
						`[githubWebhook] PR #${pr.number as number} merged on ${repoFullName} — diff touches convex/ (deploy decision is the coordinator's, no task filed)`,
					);
				}
			}
		}

		return new Response("OK", { status: 200 });
	}),
});

// ── Clerk webhook — keeps orgMembership live ─────────────────────────────────
// POST /clerk/webhook
// Svix-signed (headers svix-id, svix-timestamp, svix-signature; secret
// CLERK_WEBHOOK_SECRET = whsec_<base64>). FAIL CLOSED like /github/webhook: a
// deployment without the secret refuses every delivery, and nothing is written
// before the signature has been verified. Handles organizationMembership.
// created / updated / deleted; any other event type is acknowledged and ignored.
http.route({
	path: "/clerk/webhook",
	method: "POST",
	handler: httpAction(async (ctx, request) => {
		const body = await request.text();

		const secret = process.env.CLERK_WEBHOOK_SECRET;
		if (!secret) {
			console.error(
				"[clerkWebhook] CLERK_WEBHOOK_SECRET is not set — refusing delivery",
			);
			return new Response("Server misconfiguration", { status: 500 });
		}
		const verdict = await verifySvixWebhook(
			{
				id: request.headers.get("svix-id"),
				timestamp: request.headers.get("svix-timestamp"),
				signature: request.headers.get("svix-signature"),
				rawBody: body,
			},
			{ secret },
		);
		if (!verdict.ok) {
			if (verdict.refusal.reason === "webhook-secret-invalid") {
				console.error(
					"[clerkWebhook] CLERK_WEBHOOK_SECRET is not in whsec_<base64> form — refusing delivery",
				);
				return new Response("Server misconfiguration", { status: 500 });
			}
			console.error(
				`[clerkWebhook] delivery refused: ${verdict.refusal.reason}`,
			);
			return new Response("Invalid signature", { status: 401 });
		}

		let payload: unknown;
		try {
			payload = JSON.parse(body);
		} catch {
			return new Response("Invalid JSON", { status: 400 });
		}
		const parsed = clerkMembershipEvent(payload, {
			svixTimestampSeconds: Number(request.headers.get("svix-timestamp")),
		});
		if (!parsed.ok) {
			return new Response("Missing organisation or user id", { status: 400 });
		}
		if (parsed.kind === "ignore") {
			console.log("[clerkWebhook] ignored event type");
			return new Response("OK - event ignored", { status: 200 });
		}
		if (parsed.kind === "upsert" && parsed.orgSlug === undefined) {
			return new Response("Missing organisation slug", { status: 400 });
		}

		const outcome = await ctx.runMutation(
			internal.orgMembership.applyClerkMembershipEvent,
			{
				kind: parsed.kind,
				clerkOrgId: parsed.orgId,
				clerkOrgSlug: parsed.orgSlug,
				clerkUserId: parsed.personId,
				role: parsed.role,
				eventAt: parsed.eventAt,
			},
		);
		if (outcome === "stale") {
			console.log(
				`[clerkWebhook] stale ${parsed.kind} ignored (event time ${parsed.eventAt} is not newer than the applied state)`,
			);
		}
		return new Response(`OK - ${outcome}`, { status: 200 });
	}),
});

// ── credentials:issueBearerFromClerk — VP Clerk JWT → Bearer exchange ────────
// POST /issueBearerFromClerk
// Called by the webapp /auth/extension-callback page (Clerk-protected).
// Verifies Clerk JWT, resolves/creates workspace, issues 7d Bearer token.
// Raw token returned once in response; SHA-256 hash stored in userBearerTokens.
http.route({
	path: "/issueBearerFromClerk",
	method: "POST",
	handler: httpAction(async (ctx, request) => {
		const mod = await import("./credentials");
		return mod.handleIssueBearerFromClerk(ctx, request);
	}),
});

// OPTIONS preflight for /issueBearerFromClerk
http.route({
	path: "/issueBearerFromClerk",
	method: "OPTIONS",
	handler: httpAction(async (ctx, request) => {
		const mod = await import("./credentials");
		return mod.handleIssueBearerFromClerk(ctx, request);
	}),
});

// ── Gumroad webhook — VantagePeers self-host pack auto-delivery ───────────────
// POST /api/gumroad-webhook
// Gumroad sends application/x-www-form-urlencoded with X-Gumroad-Signature.
// Delegates to an internal action (Node runtime) for HMAC verification,
// license generation, and Resend email delivery.
http.route({
	path: "/api/gumroad-webhook",
	method: "POST",
	handler: httpAction(async (ctx, request) => {
		const body = await request.text();
		const signature = request.headers.get("X-Gumroad-Signature");

		const result = await ctx.runAction(internal.gumroadWebhook.handleGumroadWebhook, {
			body,
			signature,
		});

		return new Response(result.payload, {
			status: result.status,
			headers: { "Content-Type": "application/json" },
		});
	}),
});

// ─────────────────────────────────────────────────────────────────────────────
// /api/eta/verify-publish-token — Feature D backend validation for hook v1.2.0
//
// POST body: {"taskId": "k...", "expectedSha": "<sha>"}
// Header:    Authorization: Bearer <BEARER_SECRET_MASTER>
//
// Hook enforce-eta-approval-before-npm-publish v1.2.0 calls this to verify
// an Eta APPROVED token before allowing npm publish. Curl-able from any
// orchestrator host (no CONVEX_DEPLOYMENT required — that's the point).
//
// Response 200 {valid: true, taskId, completedAt} when:
//   - master bearer valid (judged by @vantageos/cloud-identity)
//   - expectedSha is a full 40-hex commit SHA
//   - task exists AND is a fleet task (a task of another org answers task-not-found)
//   - task.assignedTo is in the configured reviewer set (reviewer + fallback)
//   - task.status === "done"
//   - task.completionNote carries the [ETA-APPROVED] marker and the full SHA
//
// Response 200 {valid: false, reason: "<machine-readable>"} when any check fails.
//   reasons: bearer-invalid / invalid-body / missing-fields / invalid-sha
//            / task-not-found / wrong-assignee / wrong-status / not-approved
//            / sha-not-in-note
//
// Response 401 when no Authorization header.
// Response 500 when BEARER_SECRET_MASTER env var is missing (server misconfig).
//
// Read-only + idempotent + leaks only the verification verdict and completedAt:
// no note text, no assignee, no status of a task is ever echoed.
// ─────────────────────────────────────────────────────────────────────────────

async function timingSafeEqualHttp(a: string, b: string): Promise<boolean> {
	const encoder = new TextEncoder();
	const aBytes = encoder.encode(a);
	const bBytes = encoder.encode(b);
	if (aBytes.length !== bBytes.length) {
		const dummy = new Uint8Array(aBytes.length);
		const aKey = await crypto.subtle.importKey(
			"raw",
			aBytes,
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
		await crypto.subtle.sign("HMAC", aKey, dummy);
		return false;
	}
	let diff = 0;
	for (let i = 0; i < aBytes.length; i++) {
		diff |= aBytes[i] ^ bBytes[i];
	}
	return diff === 0;
}

http.route({
	path: "/api/eta/verify-publish-token",
	method: "POST",
	handler: httpAction(async (ctx, request) => {
		const authHeader = request.headers.get("Authorization") ?? "";
		if (authHeader.replace(/^Bearer\s+/i, "").trim() === "") {
			return new Response("missing-bearer", { status: 401 });
		}
		const masterSecret = process.env.BEARER_SECRET_MASTER ?? "";
		if (!masterSecret) {
			return new Response("server-misconfig", { status: 500 });
		}
		// The master bearer is judged by @vantageos/cloud-identity (hashed,
		// constant-time); no local compare.
		const bearer = await validateMasterBearer(authHeader, masterSecret);
		if (!bearer.ok) {
			return Response.json({ valid: false, reason: "bearer-invalid" });
		}

		let body: { taskId?: unknown; expectedSha?: unknown };
		try {
			body = (await request.json()) as { taskId?: unknown; expectedSha?: unknown };
		} catch {
			return Response.json({ valid: false, reason: "invalid-body" });
		}
		const { taskId, expectedSha } = body;
		if (typeof taskId !== "string" || typeof expectedSha !== "string") {
			return Response.json({ valid: false, reason: "missing-fields" });
		}
		if (taskId === "" || expectedSha === "") {
			return Response.json({ valid: false, reason: "missing-fields" });
		}

		// The verdict is computed inside the database layer (convex/publishApproval.ts):
		// a task of another organisation answers as "task-not-found", and the
		// response carries a reason code or the completion time, never note text.
		const verdict = await ctx.runQuery(internal.publishApproval.verdictForPublish, {
			taskId,
			expectedSha,
		});
		if (!verdict.valid) {
			return Response.json({ valid: false, reason: verdict.reason });
		}
		return Response.json({
			valid: true,
			taskId,
			completedAt: verdict.completedAt,
		});
	}),
});

export default http;
