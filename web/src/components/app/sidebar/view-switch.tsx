import { useNavigate } from "@tanstack/react-router";
import { PersonAvatar } from "#/components/auth/parts.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import type { Me } from "#/lib/api/index.ts";
import {
	readPref,
	type SidebarView,
	sidebarTeam,
	sidebarView,
	writePref,
} from "#/lib/preferences.ts";
import { shortcutLabel } from "#/lib/shortcuts.ts";
import { currentTeam } from "./team-model.ts";

const focusRing =
	"outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-0";

/**
 * Switching the sidebar's view also moves the page, so the two never disagree: Personal opens Home
 * (your main agent), Team opens the sidebar's team on its Overview, never a tab left from before.
 */
export function useSwitchView(me: Me) {
	const navigate = useNavigate();
	return (view: SidebarView) => {
		const viewer = me.person.id;
		writePref(sidebarView(viewer), view);
		if (view === "personal") {
			void navigate({ to: "/" });
			return;
		}
		const team = currentTeam(me.teams, readPref(sidebarTeam(viewer)));
		if (team)
			void navigate({ to: "/teams/$teamId", params: { teamId: team.id } });
	};
}

/** Personal or Team: what the sidebar lists, kept per viewer. Changes no access. */
export function ViewSwitch({
	me,
	view,
	onView,
	controls,
	teamDot,
}: {
	me: Me;
	view: SidebarView;
	onView: (v: SidebarView) => void;
	controls?: string;
	teamDot: boolean;
}) {
	const tab =
		"flex h-10 flex-1 basis-0 cursor-pointer items-center justify-center gap-2 rounded-[10px] g2 border-0 bg-transparent px-3 font-semibold text-body text-muted-foreground transition-[background-color,color] duration-140 ease-finish hover:bg-state-hover aria-selected:bg-glass-on aria-selected:text-foreground";
	return (
		<div
			role="tablist"
			aria-label="Workspace"
			className="g2 relative flex gap-1 rounded-[14px] bg-state-hover p-1"
		>
			<button
				type="button"
				role="tab"
				aria-selected={view === "personal"}
				aria-controls={controls}
				onClick={() => onView("personal")}
				className={`${tab} ${focusRing}`}
			>
				<PersonAvatar person={me.person} className="size-[22px] text-micro" />
				Personal
			</button>
			<button
				type="button"
				role="tab"
				aria-selected={view === "team"}
				aria-controls={controls}
				onClick={() => onView("team")}
				className={`${tab} ${focusRing}`}
			>
				<Icon name="users" size={20} strokeWidth={1.5} className="flex-none" />
				<span className={teamDot ? "text-gold-text" : undefined}>
					Team
					{teamDot ? <span className="sr-only">, needs you</span> : null}
				</span>
			</button>
		</div>
	);
}

/** Folds the sidebar to the strip (⌘B), at the top of either view. */
export function CollapseButton({ onCollapse }: { onCollapse: () => void }) {
	return (
		<button
			type="button"
			onClick={onCollapse}
			aria-label="Collapse the sidebar"
			title={`Collapse the sidebar ${shortcutLabel("b")}`}
			className={`grid size-[30px] cursor-pointer place-items-center rounded-[9px] g2 border-0 bg-transparent text-muted-foreground transition-[background-color,color] duration-140 ease-finish hover:bg-state-hover hover:text-foreground ${focusRing}`}
		>
			<Icon name="sidebar" size={18} strokeWidth={1.5} />
		</button>
	);
}
