import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import {
	Quiet,
	SettingsHeader,
	SettingsScene,
} from "#/components/settings/parts.tsx";

// ponytail: nothing to switch on until real alerts exist. Events stream per conversation only, so
// the web app can't hear when something new needs the person; a switch would promise what it can't do.
export function NotificationsSection() {
	return (
		<SettingsScene
			scene="nebula-ring"
			art={
				<AgentAvatar
					character="night-lantern"
					state="sleeping"
					size={112}
					className="drop-shadow-[0_10px_18px_#000000b3]"
				/>
			}
		>
			<SettingsHeader eyebrow="On this device" title="Notifications">
				This browser will tell you when something needs you, even with oryxa in
				another tab.
			</SettingsHeader>
			<Quiet>
				Coming soon. Until then, Needs you on Home keeps everything.
			</Quiet>
		</SettingsScene>
	);
}
