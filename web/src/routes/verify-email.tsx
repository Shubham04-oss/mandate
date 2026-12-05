import { createFileRoute } from "@tanstack/react-router";
import { cn } from "cn";
import { useState } from "react";
import {
	Aside,
	AuthForm,
	AuthLayout,
	authButton,
	FormError,
	FormNote,
	Lead,
	StatusIcon,
	SubmitButton,
	TextLink,
	Title,
} from "#/components/auth/auth-layout.tsx";
import { CodeInput, PasswordInput } from "#/components/auth/parts.tsx";
import { StartAgain } from "#/components/auth/start-again.tsx";
import { field, useSignIn } from "#/components/auth/use-sign-in.ts";
import { Badge } from "#/components/ui/badge.tsx";
import { buttonVariants } from "#/components/ui/button.tsx";
import { Field, FieldDescription, FieldLabel } from "#/components/ui/field.tsx";
import { ApiError, api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import { minPassword } from "#/lib/password.ts";
import {
	holdSignUpPassword,
	readFlow,
	verifyPassword,
} from "#/lib/sign-in-flow.ts";

// Reached from sign-up, or from any sign-in whose email isn't verified yet (`next: verify_email`).
export const Route = createFileRoute("/verify-email")({
	head: () => ({ meta: [{ title: `Check your inbox · ${brand.name}` }] }),
	ssr: false,
	component: VerifyEmail,
});

function VerifyEmail() {
	const [flow] = useState(readFlow);
	const [resent, setResent] = useState(false);
	const { busy, error, run, act } = useSignIn();
	const pending = flow.pending;
	// A sign-up's password is held in memory only: after a reload, or one the core refused, ask here.
	const [askPassword, setAskPassword] = useState(
		() => !!flow.signUp && verifyPassword(flow, "") === undefined,
	);

	if (!pending) return <StartAgain />;

	const verify = async (data: FormData) => {
		// Not trimmed: a password is used exactly as typed.
		const typed = String(data.get("password") ?? "");
		try {
			const outcome = await api.auth.verifyEmail(
				pending,
				field(data, "code"),
				verifyPassword(flow, typed),
			);
			holdSignUpPassword(undefined);
			return outcome;
		} catch (e) {
			if (flow.signUp && e instanceof ApiError && e.code === "invalid_input") {
				holdSignUpPassword(undefined);
				setAskPassword(true);
			}
			throw e;
		}
	};

	return (
		<AuthLayout scenes="sign-up">
			<AuthForm
				label="Verify your email"
				onSubmit={(data) =>
					run(() => verify(data), { signedInTo: "/email-verified" })
				}
			>
				<StatusIcon icon="mail" />
				<Title>Check your inbox</Title>
				<Lead>
					We sent a 6-digit code to{" "}
					{flow.email ? (
						<Badge variant="secondary">{flow.email}</Badge>
					) : (
						"your email"
					)}
					. Enter it to finish signing up.
				</Lead>
				<div className="flex gap-2">
					<a
						href="https://mail.google.com"
						target="_blank"
						rel="noreferrer"
						className={buttonVariants({
							variant: "secondary",
							size: "md",
							className: cn("flex-1", authButton.ghost),
						})}
					>
						Open Gmail
					</a>
					<a
						href="https://outlook.live.com"
						target="_blank"
						rel="noreferrer"
						className={buttonVariants({
							variant: "secondary",
							size: "md",
							className: cn("flex-1", authButton.ghost),
						})}
					>
						Open Outlook
					</a>
				</div>
				<FormNote>{resent ? "We sent a new code." : null}</FormNote>
				<FormError message={error} />
				<CodeInput id="code" label="Verification code" />
				{askPassword ? (
					<Field className="gap-1.5">
						<FieldLabel htmlFor="password">Password</FieldLabel>
						<PasswordInput
							id="password"
							name="password"
							autoComplete="new-password"
							required
							minLength={minPassword}
							aria-describedby="password-hint"
						/>
						<FieldDescription id="password-hint">
							We don't keep your password until your email is confirmed, so
							enter it again here.
						</FieldDescription>
					</Field>
				) : null}
				<SubmitButton disabled={busy}>
					{busy ? "Checking…" : "Verify email"}
				</SubmitButton>
				<Aside>
					No email after a minute?{" "}
					<button
						type="button"
						disabled={busy}
						onClick={() =>
							act(
								() => api.auth.resendVerification(pending),
								() => setResent(true),
							)
						}
						className="cursor-pointer border-0 bg-transparent p-0 font-label text-foreground hover:underline"
					>
						Send it again
					</button>
				</Aside>
				{/* Worded the same whatever happened: the core never says whether the email has an account. */}
				<Aside>
					Didn't get a code? Check your email address, then{" "}
					<TextLink to="/sign-up">sign up again</TextLink>.
				</Aside>
			</AuthForm>
		</AuthLayout>
	);
}
