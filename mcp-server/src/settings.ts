/**
 * The one declaration of every environment setting the HTTP MCP server reads
 * (rule S-37). A variable that is read but not declared here is a defect: the
 * declaration is the contract, and `test/http-hardening.test.ts` fails when a
 * `process.env.X` / `env.X` read in `server-http.ts` or `src/**` names an
 * undeclared X.
 *
 * Code reads a setting through {@link setting}, never through `process.env`
 * directly. The read is live (per call), because tests and `/health` rely on
 * the environment as it is now, not as it was at import.
 * One exception: `src/auth.ts` reads CLERK_JWT_AUDIENCE directly (reason there).
 *
 * Start-up ({@link validateSettings}) refuses, with ONE message naming every
 * problem and never a value, when a REQUIRED setting is missing or a set
 * setting has an invalid form. A secret is masked in {@link describeSettings},
 * the only serialisation of the configuration.
 *
 * Classification rule: a setting is REQUIRED only when the server already
 * cannot start without it. Making a currently-optional setting required would
 * silently break a running deployment, so none is.
 */

export type SettingKind =
	| "string"
	| "url"
	| "int"
	| "flag"
	| "list"
	| "origins";

export type SettingDecl = {
	readonly name: string;
	readonly kind: SettingKind;
	readonly required: boolean;
	readonly secret: boolean;
	/** Only on an optional setting. */
	readonly default?: string;
	readonly description: string;
};

export const SETTINGS = [
	{
		name: "AUTHORIZE_AUTHORIZED_PARTIES",
		kind: "list",
		required: false,
		secret: false,
		description:
			"Extra comma-separated origins accepted as `azp` of a Clerk session token on /authorize.",
	},
	{
		name: "AUTHORIZE_CALLBACK_URL",
		kind: "url",
		required: false,
		secret: false,
		description: "URL Clerk returns the person to after sign-in (/authorize).",
	},
	{
		name: "AUTHORIZE_DASHBOARD_URL",
		kind: "url",
		required: false,
		secret: false,
		description:
			"Dashboard page linked from the /authorize no-organisation page (https, or http on a loopback host). Unset or otherwise: no link.",
	},
	{
		name: "AUTHORIZE_SIGN_IN_URL",
		kind: "url",
		required: false,
		secret: false,
		description: "Clerk sign-in page the /authorize flow redirects to.",
	},
	{
		name: "AUTHORIZE_STATE_SECRET",
		kind: "string",
		required: false,
		secret: true,
		description: "HMAC key (32+ characters) signing the /authorize state blob.",
	},
	{
		name: "BEARER_SECRET_MASTER",
		kind: "string",
		required: false,
		secret: true,
		description:
			"Master bearer token of the fleet service account. Unset disables the master path.",
	},
	{
		name: "CLERK_DOMAIN",
		kind: "url",
		required: false,
		secret: false,
		description:
			"Frontend API origin of the Clerk instance (issuer of Clerk JWTs). No default.",
	},
	{
		name: "CLERK_JWT_AUDIENCE",
		kind: "string",
		required: false,
		secret: false,
		default: "convex",
		description: "Expected `aud` claim of a Clerk session JWT.",
	},
	{
		name: "CLERK_JWT_TEMPLATE",
		kind: "string",
		required: false,
		secret: false,
		default: "convex",
		description: "Clerk JWT template minted for the service account.",
	},
	{
		name: "CLERK_PUBLISHABLE_KEY",
		kind: "string",
		required: false,
		secret: false,
		description: "Clerk publishable key (handshake).",
	},
	{
		name: "CLERK_SECRET_KEY",
		kind: "string",
		required: false,
		secret: true,
		description: "Clerk Backend API secret key.",
	},
	{
		name: "CLERK_SERVICE_ACCOUNT_USER_ID",
		kind: "string",
		required: false,
		secret: false,
		description: "Clerk user id of the MCP server's own service account.",
	},
	{
		name: "CONVEX_URL_INTERNAL",
		kind: "url",
		required: true,
		secret: false,
		description:
			"Internal Convex deployment URL. The server cannot boot without it (boot check, master route).",
	},
	{
		name: "GITHUB_TOKEN",
		kind: "string",
		required: false,
		secret: true,
		description: "GitHub token used to resolve [[pr:...]] state tokens.",
	},
	{
		name: "MCP_ALLOWED_ORIGINS",
		kind: "origins",
		required: false,
		secret: false,
		description:
			"Extra browser origins admitted on the MCP route (S-22): comma-separated exact origins, e.g. https://app.example.com. claude.ai, chatgpt.com and this server's own origin are always admitted.",
	},
	{
		name: "MCP_TOOL_RATE_LIMIT_PER_MIN",
		kind: "int",
		required: false,
		secret: false,
		default: "600",
		description:
			"Ceiling of MCP requests per verified caller per 60 seconds (S-24).",
	},
	{
		name: "OPENAI_APPS_CHALLENGE",
		kind: "string",
		required: false,
		secret: false,
		description:
			"OpenAI apps domain-verification token, served publicly at /.well-known/openai-apps-challenge. Unset or blank: 404.",
	},
	{
		name: "PORT",
		kind: "int",
		required: false,
		secret: false,
		default: "3000",
		description: "Listening port (Railway injects it).",
	},
	{
		name: "PUBLIC_BASE_URL",
		kind: "url",
		required: false,
		secret: false,
		description: "Public origin of this server, used in OAuth metadata.",
	},
	{
		name: "RAILWAY_GIT_COMMIT_SHA",
		kind: "string",
		required: false,
		secret: false,
		description: "Deployed commit, injected by Railway.",
	},
	{
		name: "STATE_TOKENS_DEFAULT_REPO",
		kind: "string",
		required: false,
		secret: false,
		description: "Default owner/repo for a bare [[pr:#N]] state token.",
	},
	{
		name: "VANTAGE_ACTOR_CREDENTIAL_MODE",
		kind: "string",
		required: false,
		secret: false,
		description: "`strict` (default) or `permissive` acting-name enforcement.",
	},
	{
		name: "VP_EMIT_UI_MARKERS",
		kind: "flag",
		required: false,
		secret: false,
		description: "`1` or `true` emits UI markers in tool results.",
	},
	{
		name: "VP_TEST_MODE",
		kind: "flag",
		required: false,
		secret: false,
		description: "`1` stops server-http.ts from binding a socket (tests).",
	},
	{
		name: "VP_TOOL_EXPOSURE_PATH",
		kind: "string",
		required: false,
		secret: false,
		description:
			"Path of the tool-exposure manifest, overriding the bundled one.",
	},
	{
		name: "WHOAMI_ID_SECRET",
		kind: "string",
		required: false,
		secret: true,
		description: "HMAC key (32+ characters) deriving opaque caller ids.",
	},
] as const satisfies readonly SettingDecl[];

export type SettingName = (typeof SETTINGS)[number]["name"];

const BY_NAME: ReadonlyMap<string, SettingDecl> = new Map(
	SETTINGS.map((s) => [s.name, s]),
);

type Env = Readonly<Record<string, string | undefined>>;

export function declaredSetting(name: string): SettingDecl | undefined {
	return BY_NAME.get(name);
}

/**
 * The value of a declared setting, or its declared default, or undefined.
 * Reads the live environment. Throws on an undeclared name (a defect, never a
 * silent undefined).
 */
export function setting(
	name: SettingName,
	env: Env = process.env,
): string | undefined {
	const decl = BY_NAME.get(name);
	if (!decl) throw new Error(`undeclared setting: ${String(name)}`);
	return env[name] ?? ("default" in decl ? decl.default : undefined);
}

/** Splits a comma-separated list, trimming and dropping empty entries. */
export function listSetting(
	name: SettingName,
	env: Env = process.env,
): string[] {
	return (setting(name, env) ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

/** A strict integer >= 1, or null. */
export function parsePositiveInt(raw: string | undefined): number | null {
	if (raw === undefined || !/^[0-9]+$/.test(raw.trim())) return null;
	const n = Number(raw.trim());
	return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/** A browser origin in canonical form (`scheme://host[:port]`), or null. */
export function canonicalOrigin(raw: string): string | null {
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		return null;
	}
	if (u.protocol !== "https:" && u.protocol !== "http:") return null;
	return u.origin;
}

function isCanonicalOriginForm(raw: string): boolean {
	const canonical = canonicalOrigin(raw);
	return canonical !== null && canonical === raw.toLowerCase();
}

export type SettingsCheck =
	| { ok: true }
	| { ok: false; problems: string[]; message: string };

/**
 * Checks the environment against the declaration. Every problem is named; no
 * value is ever put in the result. A set-but-invalid setting is refused, never
 * replaced by its default.
 *
 * Format checks apply to `int` and `origins` settings. The pre-existing `url`
 * settings are NOT format-checked here: each is validated by its own consumer
 * today, and refusing start-up on a form a running deployment already
 * tolerates would take it down.
 */
export function validateSettings(env: Env = process.env): SettingsCheck {
	const problems: string[] = [];
	for (const decl of SETTINGS as readonly SettingDecl[]) {
		const raw = env[decl.name];
		const present = raw !== undefined && raw.trim() !== "";
		if (decl.required && !present) {
			problems.push(`${decl.name}: required, missing (expected: ${decl.kind})`);
			continue;
		}
		if (raw === undefined) continue;
		if (decl.kind === "int" && present && parsePositiveInt(raw) === null) {
			problems.push(`${decl.name}: invalid (expected: a positive integer)`);
		}
		if (decl.kind === "origins" && present) {
			const entries = raw.split(",").map((s) => s.trim());
			if (entries.some((e) => e === "" || !isCanonicalOriginForm(e))) {
				problems.push(
					`${decl.name}: invalid (expected: comma-separated origins like https://host[:port], no path)`,
				);
			}
		}
	}
	if (problems.length === 0) return { ok: true };
	return {
		ok: false,
		problems,
		message: `[vantage-peers-mcp] invalid configuration, refusing to start:\n  ${problems.join("\n  ")}`,
	};
}

export const MASKED = "[masked]";

/**
 * The only serialisation of the configuration. A secret is reported as set or
 * unset and its value is replaced by {@link MASKED}; enumerating skips nothing
 * but never reveals a secret.
 */
export function describeSettings(
	env: Env = process.env,
): Array<{ name: string; set: boolean; secret: boolean; value?: string }> {
	return (SETTINGS as readonly SettingDecl[]).map((decl) => {
		const raw = env[decl.name];
		const set = raw !== undefined && raw !== "";
		if (!set) return { name: decl.name, set, secret: decl.secret };
		return {
			name: decl.name,
			set,
			secret: decl.secret,
			value: decl.secret ? MASKED : raw,
		};
	});
}
