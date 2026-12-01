import { Link } from "@tanstack/react-router";
import { Icon } from "#/components/icons/icon.tsx";
import type { HomeScope } from "#/lib/preferences.ts";
import { greeting } from "./briefing.ts";
import { cardLink } from "./home-card.tsx";

const scopes: { id: HomeScope; label: string }[] = [
	{ id: "me", label: "Me" },
	{ id: "org", label: "Whole org" },
];

/**
 * The greeting, and for owners and admins a switch between their own day and the whole org's,
 * which every card below follows. Members see only their own, so they get no switch.
 */
export function HomeHeader({
	name,
	canSeeOrg,
	scope,
	onScope,
}: {
	name: string;
	canSeeOrg: boolean;
	scope: HomeScope;
	onScope: (scope: HomeScope) => void;
}) {
	return (
		<header className="flex flex-wrap items-center gap-x-4 gap-y-3">
			<h2 className="m-0 mr-auto text-balance text-hero">{greeting(name)}</h2>
			{canSeeOrg ? (
				<>
					<fieldset
						// one sunken track; the chosen scope is a raised thumb inside it
						className="m-0 flex min-w-0 gap-0.5 rounded-full border-0 bg-state-hover p-[3px] shadow-hair"
					>
						<legend className="sr-only">Show</legend>
						{scopes.map((s) => (
							<button
								key={s.id}
								type="button"
								aria-pressed={s.id === scope}
								onClick={() => onScope(s.id)}
								className={`h-7 shrink-0 cursor-pointer rounded-full border-0 px-3 font-label text-ui transition-[background-color,color,box-shadow] duration-140 ease-finish ${s.id === scope ? "bg-raised text-foreground shadow-raised" : "bg-transparent text-muted-foreground hover:text-foreground"}`}
							>
								{s.label}
							</button>
						))}
					</fieldset>
					{/* ponytail: access moves to agent and team pages in Step B; until then it is in Settings */}
					<Link
						to="."
						search={(prev) => ({ ...prev, settings: "tools" })}
						className={`${cardLink} text-meta text-muted-foreground`}
					>
						Manage access
						<Icon name="chevron-right" size={14} />
					</Link>
				</>
			) : null}
		</header>
	);
}
