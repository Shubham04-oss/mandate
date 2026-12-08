import { cn } from "cn";
import { useState } from "react";
import { toast } from "sonner";
import { Icon } from "#/components/icons/icon.tsx";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "#/components/ui/alert-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import {
	dotTone,
	type LocalSource,
	modelOf,
	refreshSources,
	runOn,
	unavailableText,
	usable,
	useLocalSources,
} from "#/lib/local-sources.ts";
import { usePref, writePref } from "#/lib/preferences.ts";

/** A small status dot, in the app's state colours. */
export function Dot({ status }: { status?: LocalSource["status"] }) {
	return (
		<span
			aria-hidden="true"
			className={cn(
				"size-1.5 flex-none rounded-full",
				status ? dotTone[status] : "bg-transparent",
			)}
		/>
	);
}

/**
 * Where the next message runs: Mandate's model, or one of the person's own AI apps on this Mac.
 * Only in the Mac app with at least one app installed; nothing anywhere else.
 */
export function RunOnPicker() {
	const { bridge, sources } = useLocalSources();
	const picked = usePref(runOn);
	const [warning, setWarning] = useState(false);
	if (!bridge || !sources.some((s) => s.installed)) return null;
	const current = sources.find((s) => s.kind === picked && usable(s));

	const pick = (value: string) => {
		const next = runOn.parse(value);
		const source = sources.find((s) => s.kind === next);
		// a beta app asks once before its first chat
		if (source?.beta && !source.betaAcknowledged) setWarning(true);
		else writePref(runOn, next);
	};
	const acknowledge = async () => {
		setWarning(false);
		const ok = await bridge.acknowledgeBeta("agy").catch(() => false);
		if (!ok) {
			toast("Couldn't turn on Antigravity. Try again.");
			return;
		}
		await refreshSources(bridge);
		writePref(runOn, "agy");
	};

	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button
							type="button"
							variant="ghost"
							size="sm"
							aria-label={`Run on ${current?.displayName ?? "Mandate"}`}
							className="h-9 flex-none rounded-xl px-2.5"
						/>
					}
				>
					{current?.displayName ?? "Mandate"}
					<Icon name="chevron-down" />
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" side="top" className="w-auto min-w-64">
					<DropdownMenuRadioGroup
						value={current?.kind ?? "mandate"}
						onValueChange={pick}
					>
						<DropdownMenuRadioItem value="mandate">
							<Dot />
							Mandate
						</DropdownMenuRadioItem>
						{sources.map((s) => {
							const why = unavailableText(s);
							return (
								<DropdownMenuRadioItem
									key={s.kind}
									value={s.kind}
									disabled={!usable(s)}
								>
									<Dot status={s.status} />
									{s.displayName}
									{s.beta ? (
										<span className="text-meta text-muted-foreground">
											Beta
										</span>
									) : null}
									<span className="ml-auto pl-4 text-meta text-muted-foreground">
										{why ?? modelOf(s)?.label}
									</span>
								</DropdownMenuRadioItem>
							);
						})}
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
			<AlertDialog open={warning} onOpenChange={setWarning}>
				<AlertDialogContent className="w-[400px]">
					<AlertDialogHeader>
						<AlertDialogTitle>Use Antigravity?</AlertDialogTitle>
						<AlertDialogDescription>
							Antigravity is in beta, so some chats may not finish.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Not now</AlertDialogCancel>
						<AlertDialogAction onClick={() => void acknowledge()}>
							Use Antigravity
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
}
