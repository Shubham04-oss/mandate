import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
	Aside,
	AuthForm,
	AuthLayout,
	authButton,
	FormError,
	Lead,
	StatusIcon,
	SubmitButton,
	TextLink,
	Title,
} from "#/components/auth/auth-layout.tsx";
import { CodeInput, MfaFactor } from "#/components/auth/parts.tsx";
import { StartAgain } from "#/components/auth/start-again.tsx";
import { field, useSignIn } from "#/components/auth/use-sign-in.ts";
import { Button } from "#/components/ui/button.tsx";
import { api, type MfaSetup as Setup } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import { readFlow, rememberSetup } from "#/lib/sign-in-flow.ts";

// `next: mfa_setup`: the organization requires two-step and this person has none yet.
export const Route = createFileRoute("/mfa_/setup")({
	head: () => ({
		meta: [{ title: `Set up two-step sign-in · ${brand.name}` }],
	}),
	ssr: false,
	component: MfaSetup,
});

function MfaSetup() {
	const [flow] = useState(readFlow);
	const pending = flow.pending;
	// The core spends the pending step on setup, so after a reload only the saved answer works.
	const [setup, setSetup] = useState<Setup | null>(flow.setup ?? null);
	const { busy, error, run, act } = useSignIn();

	const fetchSetup = () => {
		if (!pending) return;
		act(
			() => api.auth.mfaSetup(pending),
			(answer) => {
				rememberSetup(answer);
				setSetup(answer);
			},
		);
	};

	// biome-ignore lint/correctness/useExhaustiveDependencies: fetch the factor once per pending sign-in
	useEffect(() => {
		if (!setup) fetchSetup();
	}, [pending]);

	if (!pending) return <StartAgain />;

	return (
		<AuthLayout scenes="sign-in">
			<AuthForm
				label="Set up two-step sign-in"
				onSubmit={(data) => {
					if (!setup) return;
					run(() =>
						api.auth.mfaEnable({
							pending,
							challenge: setup.challenge,
							code: field(data, "code"),
						}),
					);
				}}
			>
				<StatusIcon icon="shield-check" />
				<Title>Set up two-step sign-in</Title>
				<Lead>
					Your organization asks for a code from an authenticator app. Scan this
					with one, then enter the code it shows.
				</Lead>
				<MfaFactor setup={setup} />
				<FormError message={error} />
				{!setup && error && !busy ? (
					<Button
						type="button"
						variant="secondary"
						onClick={fetchSetup}
						className={authButton.ghost}
					>
						Try again
					</Button>
				) : null}
				<CodeInput id="code" label="Code from your authenticator app" />
				<SubmitButton disabled={busy || !setup}>
					{busy ? "Checking…" : "Turn on two-step sign-in"}
				</SubmitButton>
				<Aside>
					<TextLink to="/sign-in">Back to sign in</TextLink>
				</Aside>
			</AuthForm>
		</AuthLayout>
	);
}
