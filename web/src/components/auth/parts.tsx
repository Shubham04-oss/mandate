import { cn } from "cn";
import {
	type ComponentProps,
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useRef,
	useState,
} from "react";
import { authButton, TextLink } from "#/components/auth/auth-layout.tsx";
import { GoogleMark, Icon } from "#/components/icons/icon.tsx";
import {
	Avatar,
	AvatarFallback,
	AvatarImage,
} from "#/components/ui/avatar.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card } from "#/components/ui/card.tsx";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupInput,
} from "#/components/ui/input-group.tsx";
import {
	InputOTP,
	InputOTPGroup,
	InputOTPSlot,
} from "#/components/ui/input-otp.tsx";
import {
	Item,
	ItemActions,
	ItemContent,
	ItemDescription,
	ItemMedia,
	ItemTitle,
} from "#/components/ui/item.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import type { Invitation, MfaSetup, Org, Person } from "#/lib/api/index.ts";
import { normalizeOtp, OTP_LENGTH } from "#/lib/otp.ts";
import { checkPassword } from "#/lib/password.ts";

/** A tile inside an auth form (the invitation, an organization): a hairline well on the black page. */
export const authTile =
	"rounded-[16px] dark:bg-white/[0.02] dark:shadow-[inset_0_0_0_0.5px_#ffffff14]";

export function GoogleButton({
	children,
	lastUsed,
	disabled,
	title,
}: {
	children: ReactNode;
	lastUsed?: boolean;
	disabled?: boolean;
	title?: string;
}) {
	return (
		<Button
			variant="secondary"
			size="lg"
			disabled={disabled}
			title={title}
			className={authButton.ghost}
		>
			<GoogleMark />
			{children}
			{lastUsed && (
				<Badge
					variant="success"
					className="-translate-y-1/2 absolute top-1/2 right-2.5"
				>
					Last used
				</Badge>
			)}
		</Button>
	);
}

export function PasswordInput(props: Omit<ComponentProps<"input">, "type">) {
	const [shown, setShown] = useState(false);
	// A password typed in capitals fails without saying why; say it while they type.
	const [caps, setCaps] = useState(false);
	const readCaps = (e: KeyboardEvent<HTMLInputElement>) =>
		setCaps(e.getModifierState("CapsLock"));
	return (
		<InputGroup>
			<InputGroupInput
				type={shown ? "text" : "password"}
				{...props}
				onKeyDown={readCaps}
				onKeyUp={readCaps}
				onBlur={() => setCaps(false)}
			/>
			<InputGroupAddon align="inline-end">
				{caps ? (
					<span
						aria-live="polite"
						className="whitespace-nowrap font-label text-meta text-soft-foreground"
					>
						Caps Lock is on
					</span>
				) : null}
				<InputGroupButton
					size="icon-sm"
					aria-label={shown ? "Hide password" : "Show password"}
					aria-pressed={shown}
					onClick={() => setShown((s) => !s)}
				>
					<Icon name={shown ? "eye-off" : "eye"} strokeWidth={1.8} />
				</InputGroupButton>
			</InputGroupAddon>
		</InputGroup>
	);
}

/** Four segments that fill as the password meets more of the rules. */
export function StrengthMeter({ password }: { password: string }) {
	const { score, level } = checkPassword(password);
	return (
		// biome-ignore lint/a11y/useSemanticElements: four segments can't be drawn with a styled <meter>
		<div
			className="grid grid-cols-4 gap-1"
			role="meter"
			aria-label="Password strength"
			aria-valuemin={0}
			aria-valuemax={4}
			aria-valuenow={score}
			aria-valuetext={level}
		>
			{[1, 2, 3, 4].map((step) => (
				<i
					key={step}
					className={cn(
						"h-0.5 rounded-full",
						step <= score
							? "bg-ok-solid dark:bg-[#ededed]"
							: "bg-muted dark:bg-white/[0.08]",
					)}
				/>
			))}
		</div>
	);
}

export function PasswordRules({ password }: { password: string }) {
	const { results } = checkPassword(password);
	return (
		<ul className="m-0 grid list-none grid-cols-2 gap-x-3 gap-y-1.5 p-0 text-meta">
			{results.map((rule) => (
				<li
					key={rule.key}
					className={cn(
						"inline-flex items-center gap-1.5",
						rule.ok ? "text-soft-foreground" : "text-muted-foreground",
					)}
				>
					<Icon
						name={rule.ok ? "check" : "dot"}
						size={14}
						strokeWidth={rule.ok ? 2.4 : 2}
						className={rule.ok ? "text-ok-text" : undefined}
					/>
					{rule.label}
					<span className="sr-only">{rule.ok ? "(met)" : "(not met)"}</span>
				</li>
			))}
		</ul>
	);
}

/** Six wells for a one-time code; paste and the phone's code autofill both work. */
export function CodeInput({
	id,
	label,
	autoFocus,
}: {
	id: string;
	label: string;
	autoFocus?: boolean;
}) {
	const input = useRef<HTMLInputElement>(null);
	return (
		<InputOTP
			ref={input}
			id={id}
			name="code"
			// the sixth digit sends the form; nothing else is left to fill in
			onComplete={() => input.current?.form?.requestSubmit()}
			aria-label={label}
			maxLength={OTP_LENGTH}
			inputMode="numeric"
			pattern="^\d*$"
			pasteTransformer={normalizeOtp}
			autoFocus={autoFocus}
			containerClassName="w-full"
		>
			<InputOTPGroup className="w-full">
				{Array.from({ length: OTP_LENGTH }, (_, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: slots are positions, not items
					<InputOTPSlot key={i} index={i} />
				))}
			</InputOTPGroup>
		</InputOTP>
	);
}

/** The QR arrives as SVG text; an <img> shows it without letting it run anything. */
const qrSrc = (svg: string) =>
	`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;

/**
 * Setting up two-step sign-in: the QR for an authenticator app and its key to type or copy instead.
 * Placeholders stand in until `setup` comes.
 */
export function MfaFactor({ setup }: { setup: MfaSetup | null }) {
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const t = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(t);
	}, [copied]);
	return (
		<div
			className={cn(
				"flex items-center gap-4 bg-raised p-3 shadow-raised",
				authTile,
			)}
		>
			{setup ? (
				<img
					src={qrSrc(setup.qr_svg)}
					alt="QR code for your authenticator app"
					width={112}
					height={112}
					className="shrink-0 rounded-item bg-[image:var(--tile-face)] p-2 shadow-app-tile"
				/>
			) : (
				<Skeleton className="size-28 shrink-0 rounded-item" />
			)}
			<div className="flex min-w-0 flex-col gap-2 text-meta text-muted-foreground">
				<span>Can't scan it? Enter this key instead.</span>
				{setup ? (
					<div className="flex items-center gap-1">
						{/* a long key wraps by its groups rather than running out of the tile */}
						<Badge
							variant="secondary"
							className="h-auto w-fit shrink whitespace-normal font-mono text-meta tabular-nums"
						>
							{setup.secret.replace(/(.{4})/g, "$1 ").trim()}
						</Badge>
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label="Copy key"
							onClick={() =>
								navigator.clipboard.writeText(setup.secret).then(
									() => setCopied(true),
									() => {},
								)
							}
						>
							<Icon name={copied ? "check" : "copy"} size={16} />
						</Button>
						<span className="sr-only" aria-live="polite">
							{copied ? "Copied to clipboard" : ""}
						</span>
					</div>
				) : (
					<Skeleton className="h-6 w-40" />
				)}
			</div>
		</div>
	);
}

/** A square initial standing in for an organization's logo. */
export function OrgMark({
	initial,
	size = 44,
	brand,
}: {
	initial: string;
	size?: number;
	/** The organization's colour, when it has one; otherwise a neutral tile. */
	brand?: string;
}) {
	return (
		<span
			className={cn(
				"grid shrink-0 place-items-center rounded-row font-semibold shadow-ring",
				brand ? "text-on-scene" : "bg-selected text-foreground",
			)}
			style={{
				width: size,
				height: size,
				fontSize: Math.round(size * 0.41),
				backgroundColor: brand,
			}}
			aria-hidden="true"
		>
			{initial}
		</span>
	);
}

export function InviteCard({ invitation }: { invitation: Invitation }) {
	const { org, inviter } = invitation;
	return (
		<Card className={cn("gap-3 p-4 dark:border-0", authTile)}>
			<div className="flex items-center gap-3">
				<OrgMark initial={org.name[0] ?? "?"} brand="var(--sea-deep)" />
				<div>
					<b className="block font-semibold text-read">{org.name}</b>
					{orgSummary(org) ? (
						<small className="text-meta text-muted-foreground tabular-nums">
							{orgSummary(org)}
						</small>
					) : null}
				</div>
			</div>
			<div className="flex items-center gap-2.5 border-t pt-3 text-soft-foreground text-ui">
				{inviter ? (
					<>
						<PersonAvatar person={inviter} className="size-7" />
						<span>
							<b className="font-label text-foreground">{inviter.name}</b>{" "}
							invited {invitation.email} to join as a member.
						</span>
					</>
				) : (
					<span>You're invited to {org.name}.</span>
				)}
			</div>
		</Card>
	);
}

/** "3 people · 1 agent", or null when the core sent no counts (or only zeros, which can't be true). */
export const orgSummary = (org: Org) => {
	const { people = 0, agents = 0 } = org.summary ?? {};
	if (!people && !agents) return null;
	return `${people} ${people === 1 ? "person" : "people"} · ${agents} ${agents === 1 ? "agent" : "agents"}`;
};

/** A person's picture, or their initial when they have none. */
export function PersonAvatar({
	person,
	className,
}: {
	person: Person;
	className?: string;
}) {
	return (
		<Avatar className={className}>
			{person.avatar_url ? (
				<AvatarImage src={person.avatar_url} alt="" />
			) : null}
			<AvatarFallback className="font-label [.size-5_&]:text-micro [.size-6_&]:text-micro">
				{person.name[0] ?? "?"}
			</AvatarFallback>
		</Avatar>
	);
}

/** One organization to pick, on the screen shown when a person belongs to several. */
export function OrgChoice({
	org,
	disabled,
	onSelect,
}: {
	org: Org;
	disabled?: boolean;
	onSelect: () => void;
}) {
	return (
		<Item
			variant="raised"
			size="sm"
			className={cn("p-3 dark:hover:bg-white/[0.05]", authTile)}
			render={<button type="button" disabled={disabled} onClick={onSelect} />}
		>
			<ItemMedia>
				<OrgMark initial={org.name[0] ?? "?"} size={36} />
			</ItemMedia>
			<ItemContent className="gap-0.5">
				<ItemTitle>{org.name}</ItemTitle>
				{orgSummary(org) ? (
					<ItemDescription>{orgSummary(org)}</ItemDescription>
				) : null}
			</ItemContent>
			<ItemActions>
				<Icon name="chevron-right" className="text-muted-foreground" />
			</ItemActions>
		</Item>
	);
}

/** "Signing in as …  Use another account" */
export function SignedInAs({
	email,
	label = "Signing in as",
}: {
	email: string;
	label?: string;
}) {
	return (
		<div className="flex items-center gap-2 text-meta text-muted-foreground">
			{label} {email}
			<TextLink to="/sign-in" className="ml-auto">
				Use another account
			</TextLink>
		</div>
	);
}
