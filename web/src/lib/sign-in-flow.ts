import type {
	ApiError,
	ErrorCode,
	MfaSetup,
	Org,
	SignInOutcome,
} from "#/lib/api/index.ts";

/**
 * What a multi-step sign-in carries from one screen to the next. Kept in sessionStorage so the
 * pending id stays out of URLs and history; it expires on the core after 10 minutes anyway.
 */
export type Flow = {
	pending?: string;
	email?: string;
	orgs?: Org[];
	methods?: string[];
	/** Two-step setup's answer: the core spends the step to make it, so a reload must reuse it. */
	setup?: MfaSetup;
	/** The step came from sign-up, whose verify step sends the password again. */
	signUp?: boolean;
};

const key = "mandate.sign-in";

export function readFlow(): Flow {
	try {
		return JSON.parse(window.sessionStorage.getItem(key) ?? "{}") as Flow;
	} catch {
		return {};
	}
}

export function saveFlow(flow: Flow) {
	try {
		window.sessionStorage.setItem(key, JSON.stringify(flow));
	} catch {
		// storage off: the next step will find no pending id and send the person back to sign in
	}
}

/** Keeps two-step setup's answer beside the rest of the flow (same storage, same lifetime). */
export function rememberSetup(setup: MfaSetup) {
	saveFlow({ ...readFlow(), setup });
}

/**
 * The password typed at sign-up, in memory only (never in storage), until the verify step sends
 * it again with the emailed code: the core keeps no password before the email is confirmed.
 * A reload loses it, and the verify step then asks for it.
 */
let signUpPassword: string | undefined;

export function holdSignUpPassword(password: string | undefined) {
	signUpPassword = password;
}

/** What the verify step sends as the password: a sign-up's only, typed here or held from sign-up. */
export function verifyPassword(flow: Flow, typed: string): string | undefined {
	if (!flow.signUp) return undefined;
	return typed || signUpPassword;
}

export function clearFlow() {
	try {
		window.sessionStorage.removeItem(key);
	} catch {
		// nothing to clear
	}
}

export type StepRoute =
	| "/mfa"
	| "/mfa/setup"
	| "/choose-organization"
	| "/verify-email"
	| "/sign-in/required"
	| "/sso";

export type Plan =
	| { kind: "signed_in" }
	| { kind: "step"; to: StepRoute; flow: Flow }
	| { kind: "redirect"; url: string };

/** Where a sign-in outcome (4.2) takes the person next. */
export function planOutcome(outcome: SignInOutcome, email?: string): Plan {
	if (outcome.status === "signed_in") return { kind: "signed_in" };
	const flow: Flow = {
		pending: outcome.pending,
		email,
		orgs: outcome.orgs,
		methods: outcome.methods,
	};
	switch (outcome.next) {
		case "mfa":
			return { kind: "step", to: "/mfa", flow };
		case "mfa_setup":
			return { kind: "step", to: "/mfa/setup", flow };
		case "choose_org":
			return { kind: "step", to: "/choose-organization", flow };
		case "verify_email":
			return { kind: "step", to: "/verify-email", flow };
		case "method_required":
			return { kind: "step", to: "/sign-in/required", flow };
		case "sso_required":
			return outcome.redirect_url
				? { kind: "redirect", url: outcome.redirect_url }
				: { kind: "step", to: "/sso", flow };
	}
}

/**
 * The identity provider's address from single sign-on, only if it is a full https address. In dev,
 * http on localhost passes too, for the stand-ins. Anything else (javascript:, http:, data:, a
 * relative path, something that isn't an address) is null.
 */
export function providerUrl(raw: string, dev: boolean): string | null {
	let url: URL;
	try {
		// No base: a relative or malformed value is refused, never resolved against the app.
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.protocol === "https:") return url.href;
	const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
	if (dev && url.protocol === "http:" && local) return url.href;
	return null;
}

/** Errors that end the current attempt and take the person elsewhere; the rest show in place. */
export function errorDestination(
	error: ApiError,
): "/no-access" | "/sign-in" | null {
	if (error.code === "no_access") return "/no-access";
	if (error.code === "pending_expired") return "/sign-in";
	return null;
}

/**
 * A reset link the core won't take again: used, expired, or not a token it knows.
 * ponytail: the contract doesn't name the error for a used token; these three are taken to mean it.
 */
export const linkExpired = (error: ApiError) =>
	["code_expired", "code_invalid", "not_found"].includes(error.code);

/** Messages for the `?error=` the core's SSO callback sends back to /sign-in. */
const callbackMessages: Record<string, string> = {
	no_access: "This account isn't part of an organization on oryxa yet.",
	invalid_credentials:
		"Your identity provider didn't confirm who you are. Try again.",
	pending_expired: "That took too long. Sign in again.",
	org_required:
		"Your account belongs to several organizations. Sign in with your email and password to choose one, or ask your admin.",
	mfa_required:
		"Your organization requires two-step sign-in. Sign in with your email and password to complete it.",
	email_unverified:
		"Verify your email first: sign in with your email and password, or with an emailed code, and follow the steps.",
};

export function callbackMessage(code: string | undefined): string | null {
	if (!code) return null;
	return callbackMessages[code] ?? "Signing in didn't finish. Try again.";
}

/** Swaps the core's message for a screen's own wording of some error codes. */
export function errorMessage(
	error: ApiError,
	overrides: Partial<Record<ErrorCode, string>> = {},
): string {
	return overrides[error.code] ?? error.message;
}

/**
 * What an empty sign-in is missing, named, so it isn't sent for the core's generic "check what you
 * entered"; null when both are there.
 */
export function missingSignIn(
	email: string,
	password: string,
): { field: "email" | "password"; message: string } | null {
	if (!email && !password)
		return { field: "email", message: "Enter your email and password." };
	if (!email) return { field: "email", message: "Enter your email." };
	if (!password) return { field: "password", message: "Enter your password." };
	return null;
}
