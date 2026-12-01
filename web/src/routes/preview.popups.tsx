import { createFileRoute, notFound } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import { sceneUrl } from "#/components/auth/auth-layout.tsx";
import { Wordmark } from "#/components/brand/logo.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogMedia,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "#/components/ui/alert-dialog.tsx";
import { Avatar, AvatarGroup, AvatarImage } from "#/components/ui/avatar.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	Dialog,
	DialogBody,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogIcon,
	DialogScene,
	DialogTitle,
	DialogTrigger,
} from "#/components/ui/dialog.tsx";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "#/components/ui/empty.tsx";
import {
	Field,
	FieldContent,
	FieldDescription,
	FieldLabel,
} from "#/components/ui/field.tsx";
import {
	HoverCard,
	HoverCardContent,
	HoverCardTrigger,
} from "#/components/ui/hover-card.tsx";
import { InputGroup, InputGroupInput } from "#/components/ui/input-group.tsx";
import { Item, ItemContent, ItemMedia } from "#/components/ui/item.tsx";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "#/components/ui/select.tsx";
import { SceneToast } from "#/components/ui/sonner.tsx";
import { Switch } from "#/components/ui/switch.tsx";
import { brand } from "#/lib/brand.ts";
import { sample } from "#/lib/sample.ts";

// A review page for the pop-up patterns: dialogs with a scene, the plain confirm, toasts,
// the hover card and the empty state. Not linked from the app.
export const Route = createFileRoute("/preview/popups")({
	// A design preview with made-up people: never part of a real build.
	beforeLoad: () => {
		if (!import.meta.env.DEV) throw notFound();
	},
	head: () => ({ meta: [{ title: `Pop-ups · ${brand.name}` }] }),
	component: PopupsPreview,
});

const team = "Platform";

function PopupsPreview() {
	return (
		<div className="min-h-dvh bg-background px-14 py-12 text-foreground">
			<div className="flex flex-wrap items-start gap-10">
				<Cell title="Dialogs" note="a scene for moments, plain for warnings">
					<div className="flex flex-wrap gap-2">
						<WelcomeDialog />
						<InviteDialog />
						<RemoveDialog />
					</div>
				</Cell>

				<Cell title="Toasts" note="a strip of scene on the edge">
					<div className="flex flex-col gap-3">
						<AgentToast />
						<ApprovalToast />
						<SceneToast
							title="Link copied"
							description={`Anyone in ${sample.org.name} with the link can open it.`}
						/>
						<div className="flex gap-2">
							<Button
								variant="outline"
								onClick={() => toast.custom(() => <AgentToast />)}
							>
								Show a toast
							</Button>
							<Button
								variant="outline"
								onClick={() =>
									toast("Link copied", {
										description: `Anyone in ${sample.org.name} with the link can open it.`,
									})
								}
							>
								Show a plain toast
							</Button>
						</div>
					</div>
				</Cell>

				<Cell title="Hover card" note="a team, from the sidebar">
					<TeamHoverCard />
				</Cell>

				<Cell title="Empty state" note="ship lines on deep sea">
					<NothingWaiting />
				</Cell>
			</div>
		</div>
	);
}

function Cell({
	title,
	note,
	children,
}: {
	title: string;
	note: string;
	children: React.ReactNode;
}) {
	return (
		<section className="flex flex-col gap-2.5">
			<span className="font-label text-meta text-muted-foreground">
				<b className="mr-1.5 font-label text-foreground">{title}</b>
				{note}
			</span>
			{children}
		</section>
	);
}

/** The one pop-up where the wordmark sits on the painting. */
function WelcomeDialog() {
	const steps = [
		{ label: "Connect Slack", done: true },
		{ label: "Invite your team", done: false },
		{ label: "Ask your agent its first question", done: false },
	];
	return (
		<Dialog>
			<DialogTrigger render={<Button variant="outline" />}>
				Welcome
			</DialogTrigger>
			<DialogContent scene className="w-[480px]">
				<DialogScene
					src={sceneUrl("galaxy-tilted")}
					variant="hero"
					position="center 55%"
				>
					<Wordmark className="absolute top-[18px] left-[22px] z-10 text-on-scene [text-shadow:0_1px_8px_var(--shade-66)]" />
				</DialogScene>
				<DialogBody className="[[data-slot=dialog-scene]+&]:-mt-[18px]">
					<DialogHeader>
						<DialogTitle>Welcome, {sample.me.name.split(" ")[0]}</DialogTitle>
						<DialogDescription>
							Your agent works only with what you grant it, and asks before it
							acts for you.
						</DialogDescription>
					</DialogHeader>
					<ol className="m-0 flex list-none flex-col gap-1 p-0">
						{steps.map((step, i) => (
							<Item
								key={step.label}
								render={<li />}
								size="xs"
								className={
									step.done
										? "h-[38px] rounded-row bg-canvas text-muted-foreground line-through"
										: "h-[38px] rounded-row bg-canvas text-soft-foreground"
								}
							>
								<ItemMedia>
									<span
										className={
											step.done
												? "grid size-5 place-items-center rounded-full bg-ok-solid text-ok-ink"
												: "grid size-5 place-items-center rounded-full bg-state-selected text-micro text-muted-foreground tabular-nums shadow-hair"
										}
									>
										{step.done ? (
											<Icon name="check" size={14} strokeWidth={2.6} />
										) : (
											i + 1
										)}
									</span>
								</ItemMedia>
								<ItemContent className="text-ui">{step.label}</ItemContent>
							</Item>
						))}
					</ol>
					<DialogFooter>
						<span className="flex-1 text-meta text-muted-foreground tabular-nums">
							1 of 3 done
						</span>
						<DialogClose render={<Button variant="outline" />}>
							Skip for now
						</DialogClose>
						<Button>Invite your team</Button>
					</DialogFooter>
				</DialogBody>
			</DialogContent>
		</Dialog>
	);
}

function InviteDialog() {
	const [byEmail, setByEmail] = useState(true);
	return (
		<Dialog>
			<DialogTrigger render={<Button variant="outline" />}>
				Invite
			</DialogTrigger>
			<DialogContent scene>
				<DialogScene src={sceneUrl("cluster-violet")} />
				<DialogBody>
					<DialogIcon>
						<Icon name="user" />
					</DialogIcon>
					<DialogHeader>
						<DialogTitle>Invite people to {team}</DialogTitle>
						<DialogDescription>
							They join as members of the team. Their agents get nothing until
							someone grants it.
						</DialogDescription>
					</DialogHeader>
					<InputGroup className="h-auto min-h-10 flex-wrap gap-1.5 px-2 py-[5px]">
						<Badge
							variant="secondary"
							className="h-[26px] gap-1.5 rounded-full bg-state-selected pr-2 pl-[3px] text-meta shadow-hair"
						>
							<Avatar className="size-5">
								<AvatarImage src={sample.member.avatar} alt="" />
							</Avatar>
							Kenji Sato
						</Badge>
						<Badge
							variant="secondary"
							className="h-[26px] rounded-full bg-state-selected px-2.5 text-meta shadow-hair"
						>
							maria@northwind.de
						</Badge>
						<InputGroupInput
							aria-label="Add people or emails"
							placeholder="Add people or emails"
							className="h-7 w-auto min-w-36 px-1 text-ui"
						/>
					</InputGroup>
					<Field orientation="horizontal">
						<FieldLabel
							htmlFor="invite-role"
							className="flex-1 font-normal text-soft-foreground text-ui"
						>
							Their role
						</FieldLabel>
						<Select
							defaultValue="member"
							items={[
								{ value: "member", label: "Member" },
								{ value: "admin", label: "Admin" },
							]}
						>
							<SelectTrigger id="invite-role">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="member">Member</SelectItem>
								<SelectItem value="admin">Admin</SelectItem>
							</SelectContent>
						</Select>
					</Field>
					<Field orientation="horizontal">
						<FieldContent>
							<FieldLabel
								htmlFor="invite-email"
								className="font-normal text-soft-foreground text-ui"
							>
								Send the invitation by email
							</FieldLabel>
							<FieldDescription>
								Or copy the link and share it yourself.
							</FieldDescription>
						</FieldContent>
						<Switch
							id="invite-email"
							checked={byEmail}
							onCheckedChange={setByEmail}
						/>
					</Field>
					<DialogFooter>
						<Button variant="outline">
							<Icon name="link" size={14} />
							Copy link
						</Button>
						<span className="flex-1" />
						<Button>Send 2 invites</Button>
					</DialogFooter>
				</DialogBody>
			</DialogContent>
		</Dialog>
	);
}

/** Warnings and destructive confirms stay plain: no scene. */
function RemoveDialog() {
	return (
		<AlertDialog>
			<AlertDialogTrigger render={<Button variant="outline" />}>
				Remove
			</AlertDialogTrigger>
			<AlertDialogContent>
				<AlertDialogMedia className="text-danger-text">
					<Icon name="trash" />
				</AlertDialogMedia>
				<AlertDialogHeader>
					<AlertDialogTitle>Remove Raya from {team}?</AlertDialogTitle>
					<AlertDialogDescription>
						Raya loses the team's access at once, and every grant she made to
						the team's agents ends with it. You can invite her again.
					</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel variant="outline">Cancel</AlertDialogCancel>
					<AlertDialogAction variant="destructive">Remove</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}

function AgentToast() {
	return (
		<SceneToast
			scene={sceneUrl("nebula-ring")}
			avatar={sample.agent.avatar}
			title="Your agent finished a task"
			description="4 sources read · 1 needs your approval"
			action={
				<Button variant="outline" size="sm">
					Open
				</Button>
			}
		/>
	);
}

function ApprovalToast() {
	return (
		<SceneToast
			scene={sceneUrl("cluster-violet")}
			avatar={sample.org.inviter.avatar}
			title="Raya approved your request"
			description="Q3 revenue figures · the answer is ready"
			action={<Button size="sm">View</Button>}
		/>
	);
}

function TeamHoverCard() {
	return (
		<HoverCard>
			<HoverCardTrigger
				href="#platform"
				className="w-fit font-label text-foreground text-ui underline decoration-border underline-offset-4"
			>
				# {team}
			</HoverCardTrigger>
			<HoverCardContent side="right" align="start">
				<div
					aria-hidden="true"
					className="scene scene-fade-b scene-dim h-[72px]"
					style={{
						backgroundImage: `url(${sceneUrl("cluster-violet")})`,
						backgroundPosition: "center 60%",
					}}
				/>
				<div className="-mt-[26px] relative flex flex-col gap-2.5 px-3.5 pb-3.5">
					<DialogIconStatic />
					<div className="flex flex-col gap-1">
						<b className="font-label text-body text-foreground">{team}</b>
						<p className="m-0 text-soft-foreground text-ui tabular-nums">
							8 members · 4 agents
						</p>
					</div>
					<div className="flex items-center gap-2.5">
						<AvatarGroup>
							{[sample.me.avatar, ...sample.org.faces.slice(0, 3)].map(
								(src) => (
									<Avatar key={src} className="size-[26px]">
										<AvatarImage src={src} alt="" />
									</Avatar>
								),
							)}
						</AvatarGroup>
						<span className="flex-1" />
						<span className="inline-flex items-center gap-1.5 font-label text-meta text-ok-text tabular-nums">
							<i className="size-1.5 rounded-full bg-ok-solid" />2 agents
							working
						</span>
					</div>
				</div>
			</HoverCardContent>
		</HoverCard>
	);
}

function DialogIconStatic() {
	return (
		<span className="grid size-9 place-items-center">
			<Icon name="user" size={18} />
		</span>
	);
}

function NothingWaiting() {
	return (
		<Empty className="h-[300px] w-[420px] flex-none justify-end gap-2 bg-sea-deep pb-[34px]">
			<i
				aria-hidden="true"
				className="absolute inset-0 bg-cover bg-center opacity-[0.55]"
				style={{ backgroundImage: `url(${sceneUrl("eclipse-corona")})` }}
			/>
			<EmptyHeader className="relative">
				<EmptyTitle className="text-on-scene">
					Nothing waiting for you
				</EmptyTitle>
				<EmptyDescription className="max-w-[280px] text-on-scene-soft">
					When an agent needs your approval, the request lands here.
				</EmptyDescription>
			</EmptyHeader>
			<EmptyContent className="relative">
				<Button className="mt-1.5 bg-on-scene text-sea-deep hover:bg-on-scene/90">
					Ask your agent
				</Button>
			</EmptyContent>
		</Empty>
	);
}
