// writeScopeCoverage.manifest.ts: the standing write-path coverage claim, one entry
// per tenant-scoped table (task k178wah61pt890dwj10xsesxj98dh9fb).
//
// The READ path of a tenant table enforces an isolation key. The WRITE path must derive
// that key from the caller's resolved scope and refuse when it cannot. Four poles per table:
//   W1 derives  a scoped NON-master member's write stores the key from its scope, not from
//               a supplied argument;
//   W2 foreign  a write supplying (or targeting) a FOREIGN org's key/row does not store it
//               (row unchanged, or stored with the caller's own key);
//   W3 refuse   a write that can derive no key (signed in with no organisation, anonymous)
//               is refused, the error naming what is missing;
//   W4 master   the fleet service account's master path still works.
//
// The set of tables is NOT listed here: writeScopeCoverage.test.ts derives it from
// convex/schema.ts (deriveTenantTables) and fails when this manifest lacks a table, names
// a table that is not derived, or points at a test title that does not exist.
//
// Each entry is exactly one of:
//   { file, poles }  the test file (relative to convex/__tests__/) and the four test()
//                    titles, which must appear there verbatim;
//   { file, masterOnly, poles }  every public door on the table refuses a non-master caller,
//                    so no scoped write exists to derive a key (no W1). W2: a signed-in
//                    member of an organisation is refused and nothing is written;
//   { exempt }       a reason of 15+ characters: no public door writes the table, or it is
//                    fleet-internal only. Never silently absent;
//   { pending }      "k178wah61pt890dwj10xsesxj98dh9fb - <what is missing>": counted and
//                    reported by the meta-test, does not fail it.

export type PoleTitles = {
	W1: string;
	W2: string;
	W3: string;
	W4: string;
};

export type CoverageEntry =
	| { file: string; poles: PoleTitles }
	| { file: string; masterOnly: string; poles: Omit<PoleTitles, "W1"> }
	| { exempt: string }
	| { pending: string };

export const WRITE_SCOPE_COVERAGE: Record<string, CoverageEntry> = {
	agentLinks: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - grant/revoke have no write-scope suite",
	},
	agent_credentials: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - mintAgentCredential/revokeAgentCredential have no write-scope suite for the stored key",
	},
	agent_relations: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - linkChild/unlinkChild have no write-scope suite",
	},
	agents: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - registerAgent/setAgentAddress/deactivateAgent/reactivateAgent/renameAgent have no write-scope suite for the stored key",
	},
	briefingNotes: {
		file: "briefingNotesWriteScope.test.ts",
		poles: {
			W1: "W1 derives: org-a creating a note gets orgId forced to its own org (human path, no createdBy)",
			W2: "W2 foreign: org-a trying to update org-b's note is refused",
			W3: "W3 refuse: an anonymous (no identity) caller is refused",
			W4: "W4 master: the master/service-account identity creates a note with no orgId (legacy/internal)",
		},
	},
	bulk_complete_runs: {
		file: "tasksWriteScope.test.ts",
		poles: {
			W1: "bulk_complete_runs W1 derives: the run row stores the caller's orgId and clerkOrgId",
			W2: "bulk_complete_runs W2 foreign: an org-b claim or seat writes no run and closes nothing",
			W3: "bulk_complete_runs W3 refuse: a signed-in caller with no organisation and an anonymous caller write no run",
			W4: "bulk_complete_runs W4 master: the service account run is stored unstamped by any client org",
		},
	},
	businessUnits: {
		file: "coreTablesWriteScope.test.ts",
		poles: {
			W1: "businessUnits W1 derives: the stored orgId and clerkOrgId come from the member's scope",
			W2: "businessUnits W2 foreign: org-b's owner, claim and units are refused and unchanged",
			W3: "businessUnits W3 refuse: a signed-in caller with no organisation and an anonymous caller write nothing",
			W4: "businessUnits W4 master: the service account creates a fleet unit and removes it",
		},
	},
	client_org_mapping: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - setQueueCoordinators (public) and oauth:provisionOrganization write it; no four-pole suite",
	},
	debateRooms: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - debate:createRoom/closeRoom/postTurn have no write-scope suite",
	},
	debateSettings: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - debate:upsertSettings has no write-scope suite",
	},
	debateTemplates: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - debate:upsertTemplate has no write-scope suite",
	},
	diary: {
		file: "coreTablesWriteScope.test.ts",
		poles: {
			W1: "diary W1 derives: the stored orgId and clerkOrgId come from the member's scope",
			W2: "diary W2 foreign: org-b's seat, entry and org claim are refused and unchanged",
			W3: "diary W3 refuse: a signed-in caller with no organisation and an anonymous caller write nothing",
			W4: "diary W4 master: the service account writes a fleet entry and deletes it",
		},
	},
	githubOwnerBindings: {
		exempt:
			"writer removed (githubOwnerBinding.ts:27); only internalMutation deactivateInstallation patches it",
	},
	githubRepoMapping: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - add/remove are master-only (issuesGithubRepoMappingErrorMonitorWriteScope: anon, non-master refused, master ok); W2/W3 poles not tagged, W1 needs a decision",
	},
	iframeEmbedSessions: {
		exempt:
			"no writer in convex/ source; the only export is the query getSession (iframeEmbedSessions.ts:81)",
	},
	issues: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - public doors updateStatus/linkCommit/verify are master-only (issuesGithubRepoMappingErrorMonitorWriteScope); W1 is not applicable, needs a decision between exempt and a stored-key pole",
	},
	kbUploads: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - kbMutationsWriteScope covers generateUploadUrl only; the kbUploads row written by claimUpload has no stored-orgId W1 pole",
	},
	memberWriterRoles: {
		exempt:
			"only internalMutation setMemberWriterRoles writes it (memberWriterRoles.ts:111); no public door",
	},
	memories: {
		file: "coreTablesWriteScope.test.ts",
		poles: {
			W1: "memories W1 derives: the stored clerkOrgId and author come from the member's scope",
			W2: "memories W2 foreign: org-b's namespace, author and rows are refused and unchanged",
			W3: "memories W3 refuse: a signed-in caller with no organisation and an anonymous caller write nothing",
			W4: "memories W4 master: the service account writes, stamped from the namespace it names",
		},
	},
	messageReceipts: {
		file: "coreTablesWriteScope.test.ts",
		poles: {
			W1: "messageReceipts W1 derives: a member's send stores its own tenant slug and Clerk org ID",
			W2: "messageReceipts W2 foreign: an org-b tenant, seat or row is never written by org-a",
			W3: "messageReceipts W3 refuse: a signed-in caller with no organisation and an anonymous caller write nothing",
			W4: "messageReceipts W4 master: the service account sends a fleet message to a named tenant",
		},
	},
	messages: {
		file: "coreTablesWriteScope.test.ts",
		poles: {
			W1: "messages W1 derives: a member's send stores its own tenant slug and Clerk org ID",
			W2: "messages W2 foreign: an org-b tenant, seat or row is never written by org-a",
			W3: "messages W3 refuse: a signed-in caller with no organisation and an anonymous caller write nothing",
			W4: "messages W4 master: the service account sends a fleet message to a named tenant",
		},
	},
	missions: {
		file: "missionsWriteScope.test.ts",
		poles: {
			W1: "W1 derives: org-a creating a mission gets orgId forced to its own org, regardless of the createdBy/pilot argument it passes",
			W2: "W2 foreign: org-a trying to update org-b's mission is refused",
			W3: "W3 refuse: an anonymous (no identity) caller is refused",
			W4: "W4 master: the master/service-account identity creates a mission with no orgId (legacy/internal)",
		},
	},
	oauth_access_tokens: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - oauth:createAccessToken/rotateRefreshToken and others (16 public mutations in oauth.ts) have no four-pole write-scope suite",
	},
	oauth_person_codes: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - oauth:putPersonCode has no four-pole write-scope suite",
	},
	oauth_refresh_tokens: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - oauth:createRefreshToken/rotateRefreshToken have no four-pole write-scope suite",
	},
	oauth_scope_profiles: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - oauth:seedDefaultProfiles/provisionOrganization/patchScopeProfileEmergency have no four-pole write-scope suite",
	},
	okfDurableExportEntries: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - rows written by the durable export worker under startOkfBundleExportDurable; no stored-orgId pole",
	},
	okfDurableExportProgress: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - okfBundleDurableCancelWriteScope covers cancel (foreign refused, owner ok, master ok); startOkfBundleExportDurable stored-orgId W1 and no-org W3 missing",
	},
	orgMembership: {
		exempt:
			"written only by internalMutation applyClerkMembershipEvent/reconcileOrgFromClerk and internalAction backfillFromClerk; no public mutation",
	},
	organization_requests: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - table added after the first enumeration; its public writers have no four-pole suite",
	},
	queue_coordinators: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - written by clientOrgMapping:setQueueCoordinators; no write-scope suite",
	},
	recurringTasks: {
		file: "coreTablesWriteScope.test.ts",
		poles: {
			W1: "recurringTasks W1 derives: the stored orgId and clerkOrgId come from the member's scope",
			W2: "recurringTasks W2 foreign: org-b's seat and schedules are refused and unchanged",
			W3: "recurringTasks W3 refuse: a signed-in caller with no organisation and an anonymous caller write nothing",
			W4: "recurringTasks W4 master: the service account creates a fleet schedule and pauses it",
		},
	},
	tasks: {
		file: "tasksWriteScope.test.ts",
		poles: {
			W1: "tasks W1 derives: the stored orgId and clerkOrgId come from the member's scope",
			W2: "tasks W2 foreign: org-b's seat, mission and tasks are refused and unchanged",
			W3: "tasks W3 refuse: a signed-in caller with no organisation and an anonymous caller write nothing",
			W4: "tasks W4 master: the service account creates a fleet task, starts it and deletes it",
		},
	},
	tool_usage: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - toolUsage:record public door has no write-scope suite (stored orgSlug/clerkOrgId derivation unpinned)",
	},
	uploadTickets: {
		pending:
			"k178wah61pt890dwj10xsesxj98dh9fb - kbMutationsWriteScope covers generateUploadUrl only; the ticket row from generateUploadUrlWithTicket has no stored-orgId W1 pole",
	},
};
