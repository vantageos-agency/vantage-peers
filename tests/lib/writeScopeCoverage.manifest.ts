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
//   { file, masterOnly, poles }  every public door that STORES a row refuses a non-master
//                    caller, so no scoped write exists to derive a key (no W1). A scoped
//                    door that only deletes is named in the reason and exercised by the
//                    poles. W2: a signed-in member of an organisation is refused and
//                    nothing is written;
//   { exempt }       a reason of 15+ characters: no public door writes the table, or it is
//                    fleet-internal only. Never silently absent.

export type PoleTitles = {
	W1: string;
	W2: string;
	W3: string;
	W4: string;
};

export type CoverageEntry =
	| { file: string; poles: PoleTitles }
	| { file: string; masterOnly: string; poles: Omit<PoleTitles, "W1"> }
	| { exempt: string };

export const WRITE_SCOPE_COVERAGE: Record<string, CoverageEntry> = {
	agentLinks: {
		file: "agentsWriteScope.test.ts",
		poles: {
			W1: "agentLinks: W1 derives: grant stores the target organisation's orgSlug and org ids from the stored agent rows",
			W2: "agentLinks: W2 foreign: an org-a admin can neither grant into org-b nor revoke org-b's link",
			W3: "agentLinks: W3 refuse: signed in with no organisation, or anonymous, no link is granted or revoked",
			W4: "agentLinks: W4 master: there is no service-account write path, both doors refuse it and nothing changes",
		},
	},
	agent_credentials: {
		file: "agentsWriteScope.test.ts",
		poles: {
			W1: "agent_credentials: W1 derives: mintAgentCredential stores the caller's own orgSlug and clerkOrgId with no org argument",
			W2: "agent_credentials: W2 foreign: org-b's credential cannot be minted, revoked or swept, an org-b slug is ignored",
			W3: "agent_credentials: W3 refuse: signed in with no organisation, or anonymous, no credential is written or revoked",
			W4: "agent_credentials: W4 master: there is no service-account write path, mint and revoke refuse it and nothing changes",
		},
	},
	agent_relations: {
		file: "agentsWriteScope.test.ts",
		poles: {
			W1: "agent_relations: W1 derives: linkChild stores the caller's own orgSlug and clerkOrgId with no org argument",
			W2: "agent_relations: W2 foreign: org-b agents and edges are out of reach, an org-b slug is ignored",
			W3: "agent_relations: W3 refuse: signed in with no organisation, or anonymous, no edge is written or removed",
			W4: "agent_relations: W4 master: there is no service-account write path, both doors refuse it and nothing changes",
		},
	},
	agents: {
		file: "agentsWriteScope.test.ts",
		poles: {
			W1: "agents: W1 derives: registerAgent stores the caller's own orgSlug and clerkOrgId with no org argument",
			W2: "agents: W2 foreign: an org-b slug is ignored on register and org-b's agent cannot be changed",
			W3: "agents: W3 refuse: signed in with no organisation, or anonymous, no registry door writes",
			W4: "agents: W4 master: the service account provisions an organisation and its seat agents carry that org's keys",
		},
	},
	briefingNotes: {
		file: "briefingNotesWriteScope.test.ts",
		poles: {
			W1: "W1 derives: org-a creating a note gets orgId forced to its own org (human path, no createdBy)",
			W2: "W2 foreign: org-a trying to update org-b's note is refused",
			W3: "W3 refuse: a signed-in caller with no organisation, and an anonymous one, create nothing",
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
		file: "oauthWriteScope.test.ts",
		masterOnly:
			"provisionOrganization* (service account or operator admin, new slug) and putPersonCode (service account) insert/patch it; other writers are internal",
		poles: {
			W2: "client_org_mapping W2 foreign: an org-a member or admin cannot write org-b's or a new mapping",
			W3: "client_org_mapping W3 refuse: no organisation and anonymous write nothing",
			W4: "client_org_mapping W4 master: the service account and the operator admin create a mapping",
		},
	},
	debateRooms: {
		file: "debateWriteScope.test.ts",
		poles: {
			W1: "debateRooms: W1 derives: a plain member opening a room stores its own tenantId and tenantOrgId with no org argument",
			W2: "debateRooms: W2 foreign: org-a cannot open a room on org-b's template nor post, close or erase org-b's room",
			W3: "debateRooms: W3 refuse: signed in with no organisation, or anonymous, no room is opened, changed or erased",
			W4: "debateRooms: W4 master: the service account posts for the seated agent and the room advances under its own tenant",
		},
	},
	debateSettings: {
		file: "debateWriteScope.test.ts",
		poles: {
			W1: "debateSettings: W1 derives: upsertSettings stores the caller's own tenantId and tenantOrgId with no org argument",
			W2: "debateSettings: W2 foreign: an org-a upsert leaves org-b's row unchanged and stores under org-a",
			W3: "debateSettings: W3 refuse: signed in with no organisation, or anonymous, no row is written",
			W4: "debateSettings: W4 master: there is no service-account write path, the door refuses it and nothing is stored",
		},
	},
	debateTemplates: {
		file: "debateWriteScope.test.ts",
		poles: {
			W1: "debateTemplates: W1 derives: upsertTemplate stores the caller's own tenantId and tenantOrgId with no org argument",
			W2: "debateTemplates: W2 foreign: the same template key writes org-a's own row and org-b's template cannot be seated, replaced or erased",
			W3: "debateTemplates: W3 refuse: signed in with no organisation, or anonymous, no template is written or erased",
			W4: "debateTemplates: W4 master: there is no service-account write path without a proof, upsert and erase refuse it",
		},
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
			"no public writer: only the internalMutations writeOperatorBinding, unbindOperatorOwner and deactivateInstallation write it (githubOwnerBinding.ts)",
	},
	githubRepoMapping: {
		file: "repoMappingTenant.test.ts",
		poles: {
			W1: "githubRepoMapping W1 derives: a member's new mapping is stamped with its own org slug and Clerk org ID",
			W2: "githubRepoMapping W2 foreign: a member can neither overwrite nor remove org-b's row",
			W3: "githubRepoMapping W3 refuse: a signed-in caller with no organisation, and an anonymous one, write nothing",
			W4: "githubRepoMapping W4 master: the service account adds a fleet row under the operator org ID and removes it",
		},
	},
	iframeEmbedSessions: {
		exempt:
			"no writer in convex/ source; the only export is the query getSession (iframeEmbedSessions.ts)",
	},
	issues: {
		file: "issuesGithubRepoMappingErrorMonitorWriteScope.test.ts",
		masterOnly:
			"updateStatus, linkCommit and verify all call requireMasterScope (convex/issues.ts); the one scoped door, erase:eraseRow, only deletes a row of the admin's own organisation and stores no key; the other writers are internal",
		poles: {
			W2: "issues W2 foreign: a member of an organisation, and another organisation's admin, are refused every public write door and the row is unchanged",
			W3: "issues W3 refuse: a signed-in caller with no organisation, and an anonymous one, write nothing",
			W4: "issues W4 master: the service account writes through its three doors, and only the organisation's own admin erases the row",
		},
	},
	kbUploads: {
		file: "kbUploadsTicketsWriteScope.test.ts",
		poles: {
			W1: "kbUploads W1 derives: claim and export bind the blob to the member's own org slug and Clerk org ID",
			W2: "kbUploads W2 foreign: a member cannot take org-b's bound blob nor export org-b's namespace",
			W3: "kbUploads W3 refuse: a signed-in caller with no organisation, and an anonymous one, bind nothing",
			W4: "kbUploads W4 master: the service account with a verified org binds the blob for that org",
		},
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
			W3: "W3 refuse: a signed-in caller with no organisation, and an anonymous one, create nothing",
			W4: "W4 master: the master/service-account identity creates a mission with no orgId (legacy/internal)",
		},
	},
	oauth_access_tokens: {
		file: "oauthWriteScope.test.ts",
		poles: {
			W1: "oauth_access_tokens W1 derives: an org admin retiring its agent revokes only its own org's person token",
			W2: "oauth_access_tokens W2 foreign: org-a cannot mint, revoke or retarget org-b's tokens",
			W3: "oauth_access_tokens W3 refuse: no organisation and anonymous write nothing",
			W4: "oauth_access_tokens W4 master: the service account mints with slug and org id taken from the profile",
		},
	},
	oauth_person_codes: {
		file: "oauthWriteScope.test.ts",
		masterOnly:
			"putPersonCode/consumePersonCode require the service account (oauth.ts:2824,2902); purge is internal",
		poles: {
			W2: "oauth_person_codes W2 foreign: an org-a member or admin cannot write or consume org-b's codes",
			W3: "oauth_person_codes W3 refuse: no organisation and anonymous write nothing",
			W4: "oauth_person_codes W4 master: the service account stores and consumes a code",
		},
	},
	oauth_refresh_tokens: {
		file: "oauthWriteScope.test.ts",
		poles: {
			W1: "oauth_refresh_tokens W1 derives: an org admin retiring its agent revokes only its own org's person refresh token",
			W2: "oauth_refresh_tokens W2 foreign: org-a cannot issue, rotate or revoke org-b's refresh tokens",
			W3: "oauth_refresh_tokens W3 refuse: no organisation and anonymous write nothing",
			W4: "oauth_refresh_tokens W4 master: the service account issues with slug and org id taken from the profile",
		},
	},
	oauth_scope_profiles: {
		file: "oauthWriteScope.test.ts",
		masterOnly:
			"service account (seedDefaultProfiles, patchScopeProfileEmergency, *AsService) or operator admin on a new slug (provisionOrganization); other writers are internal",
		poles: {
			W2: "oauth_scope_profiles W2 foreign: an org-a member or admin cannot write org-b's or a new profile",
			W3: "oauth_scope_profiles W3 refuse: no organisation and anonymous write nothing",
			W4: "oauth_scope_profiles W4 master: provisioning by the service account stamps slug and org id",
		},
	},
	okfDurableExportEntries: {
		file: "okfDurableExportWriteScope.test.ts",
		poles: {
			W1: "okfDurableExportEntries W1 derives: the entries of a member's job carry its own Clerk org ID and rows",
			W2: "okfDurableExportEntries W2 foreign: a member aiming at org-b gets no job and no entry of org-b",
			W3: "okfDurableExportEntries W3 refuse: a caller with no organisation gets no job, so no entry is written",
			W4: "okfDurableExportEntries W4 master: the service account's job writes entries under the fleet marker",
		},
	},
	okfDurableExportProgress: {
		file: "okfDurableExportWriteScope.test.ts",
		poles: {
			W1: "okfDurableExportProgress W1 derives: a member's job is keyed by its own Clerk org ID",
			W2: "okfDurableExportProgress W2 foreign: a member cannot start an export of org-b's namespace",
			W3: "okfDurableExportProgress W3 refuse: a signed-in caller with no organisation, and an anonymous one, start nothing",
			W4: "okfDurableExportProgress W4 master: the service account starts a job under the fleet marker",
		},
	},
	orgMembership: {
		file: "oauthWriteScope.test.ts",
		poles: {
			W1: "orgMembership W1 derives: an org-a admin is recorded under its own organisation and subject",
			W2: "orgMembership W2 foreign: an org-a admin or member records nobody in org-b, and a member not even in org-a",
			W3: "orgMembership W3 refuse: no organisation and anonymous write nothing",
			W4: "orgMembership W4 master: the operator admin is recorded in the organisation it creates; the service account, not a person, creates one and records nobody",
		},
	},
	organization_requests: {
		file: "oauthWriteScope.test.ts",
		poles: {
			W1: "organization_requests W1 derives: the row carries the caller's verified subject and no org column",
			W2: "organization_requests W2 foreign: another person or another org's admin cannot alter the request",
			W3: "organization_requests W3 refuse: no organisation decides nothing, anonymous and org members ask nothing",
			W4: "organization_requests W4 master: the operator admin approves and stamps slug and org id; the service account is refused",
		},
	},
	queue_coordinators: {
		file: "oauthWriteScope.test.ts",
		poles: {
			W1: "queue_coordinators W1 derives: an org admin's list is stored under its own org id only",
			W2: "queue_coordinators W2 foreign: org-a cannot name org-b, nor list org-b's agent",
			W3: "queue_coordinators W3 refuse: no organisation, anonymous and a plain member write nothing",
			W4: "queue_coordinators W4 master: the operator admin writes its own list; the service account has no path",
		},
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
		file: "toolUsageWriteScope.test.ts",
		poles: {
			W1: "tool_usage W1 derives: a member's record stores its own org and subject, ignoring a typed caller key",
			W2: "tool_usage W2 foreign: a member naming org-b by claim is refused and org-b's row is unchanged",
			W3: "tool_usage W3 refuse: a signed-in caller with no organisation, and an anonymous one, record nothing",
			W4: "tool_usage W4 master: the service account acting for an org files the forwarded key under that org",
		},
	},
	uploadTickets: {
		file: "kbUploadsTicketsWriteScope.test.ts",
		poles: {
			W1: "uploadTickets W1 derives: a member's ticket is stamped with its own org slug and Clerk org ID",
			W2: "uploadTickets W2 foreign: a member can neither mint for org-b nor consume org-b's ticket",
			W3: "uploadTickets W3 refuse: a signed-in caller with no organisation, and an anonymous one, mint and consume nothing",
			W4: "uploadTickets W4 master: the service account with a verified org mints and consumes for that org",
		},
	},
};
