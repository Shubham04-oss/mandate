import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import { PersonAvatar } from "#/components/auth/parts.tsx";
import {
	SettingRow,
	SettingsCard,
	SettingsHeader,
	SettingsScene,
} from "#/components/settings/parts.tsx";
import { Button } from "#/components/ui/button.tsx";
import { api } from "#/lib/api/index.ts";
import { errorText } from "#/lib/errors.ts";
import { roleLabel } from "#/lib/people.ts";

const appRoute = getRouteApi("/_app");

/** Who you are here. Read-only until the core can change a name (ORY-169); the password resets by email. */
export function AccountSection() {
	const { me } = appRoute.useLoaderData();
	const [sending, setSending] = useState(false);
	const email = me.person.email;
	const sendReset = async () => {
		if (!email) return;
		setSending(true);
		try {
			await api.auth.forgotPassword(email);
			toast(`We sent a link to ${email} to set a new password.`);
		} catch (e) {
			toast(errorText(e));
		} finally {
			setSending(false);
		}
	};
	return (
		<SettingsScene
			scene="galaxy-tilted"
			art={
				<PersonAvatar
					person={me.person}
					className="size-24 text-title shadow-[0_0_0_4px_#0000004d,0_10px_18px_#000000b3]"
				/>
			}
		>
			<SettingsHeader eyebrow="Account" title={me.person.name}>
				{roleLabel[me.role]} at {me.org.name}.
			</SettingsHeader>
			<SettingsCard>
				<SettingRow
					title="Email"
					description="Where sign-in links and codes are sent."
					control={
						<span className="truncate text-ui text-soft-foreground">
							{email}
						</span>
					}
				/>
				<SettingRow
					title="Password"
					description="Get a link by email to set a new one."
					control={
						<Button
							variant="secondary"
							size="sm"
							disabled={!email || sending}
							onClick={sendReset}
						>
							{sending ? "Sending…" : "Send link"}
						</Button>
					}
				/>
				<SettingRow
					title="Two-step sign-in"
					description={
						me.mfa_enabled
							? "A code from your authenticator app is asked at sign-in."
							: "Ask for a code from an authenticator app at sign-in."
					}
					control={
						<span className="text-ui text-soft-foreground">
							{me.mfa_enabled ? "On" : "Off"}
						</span>
					}
				/>
			</SettingsCard>
		</SettingsScene>
	);
}
