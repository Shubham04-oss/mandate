import { Link, type LinkProps } from "@tanstack/react-router";
import { cn } from "cn";
import {
	type ComponentProps,
	type FormEvent,
	type ReactNode,
	useEffect,
	useState,
} from "react";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import { OrbitMark } from "#/components/brand/logo.tsx";
import { Icon, type IconName } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import {
	Alert,
	AlertDescription,
	alertVariants,
} from "#/components/ui/alert.tsx";
import { Button } from "#/components/ui/button.tsx";
import type { AvatarId, AvatarState } from "#/lib/avatars.ts";
import { brand } from "#/lib/brand.ts";

export type Scene =
	| "galaxy-tilted"
	| "galaxy-tilted-close"
	| "nebula-ring"
	| "eclipse-corona"
	| "cluster-violet";

// Imported, so the build names each file by its content and it is cached for a year (public/_headers).
const plates = import.meta.glob<string>("../../assets/scenes/*.webp", {
	eager: true,
	import: "default",
});

/** A plate's address: 2048 px wide, or 1280 px for a phone's band. */
export const sceneUrl = (scene: Scene, size: "wide" | "narrow" = "wide") =>
	plates[
		`../../assets/scenes/${scene}-${size === "narrow" ? 1280 : 2048}.webp`
	];

/** Each auth screen shows one picture from its set per visit. */
export const sceneSets = {
	"sign-in": ["galaxy-tilted", "galaxy-tilted-close"],
	"sign-up": ["nebula-ring", "eclipse-corona", "cluster-violet"],
} as const satisfies Record<string, readonly Scene[]>;

export type SceneSet = keyof typeof sceneSets;

/**
 * What sits on each set's scene: a character in a glass pill and a line at the bottom. Decorative
 * and the same for everyone: a signed-out page never shows live data.
 */
const sceneArt: Record<
	SceneSet,
	{
		character: AvatarId;
		state: AvatarState;
		title: string;
		line: string;
	}
> = {
	"sign-in": {
		character: "planet-pal",
		state: "working",
		title: "Your agent",
		line: "Asks you before it changes anything",
	},
	"sign-up": {
		character: "stargazer-penguin",
		state: "idle",
		title: "Your agent",
		line: "Asks you before it changes anything",
	},
};

export function pickScene(set: SceneSet, random = Math.random): Scene {
	const scenes = sceneSets[set];
	return scenes[
		Math.min(Math.floor(random() * scenes.length), scenes.length - 1)
	];
}

/** The visit's picture, chosen after hydration so the server and the browser agree on the markup. */
function useScene(set: SceneSet): Scene | null {
	const [scene, setScene] = useState<Scene | null>(null);
	useEffect(() => setScene(pickScene(set)), [set]);
	return scene;
}

/*
 * The fields inside an auth screen, set once here so every screen in the family matches: 50 px wells
 * with a hairline in dark, quiet labels, the separator on the black page. Light keeps the app's
 * own field tokens and only takes the size. Inputs keep 16 px text below md so iOS doesn't zoom.
 */
const fieldStyles = cn(
	"**:data-[slot=field]:gap-2",
	"**:data-[slot=field-label]:font-medium **:data-[slot=field-label]:text-[12.5px] **:data-[slot=field-label]:tracking-[0.01em] **:data-[slot=field-label]:text-muted-foreground",
	// plain inputs
	"**:data-[slot=input]:h-[50px] **:data-[slot=input]:rounded-2xl **:data-[slot=input]:[corner-shape:squircle] **:data-[slot=input]:px-5 md:**:data-[slot=input]:text-[14.5px]",
	"dark:**:data-[slot=input]:bg-white/[0.02] dark:**:data-[slot=input]:shadow-[inset_0_0_0_0.5px_#ffffff14] **:data-[slot=input]:placeholder:text-muted-foreground",
	"dark:**:data-[slot=input]:focus-visible:bg-white/[0.04] dark:**:data-[slot=input]:focus-visible:shadow-[inset_0_0_0_0.5px_#ffffff40] dark:**:data-[slot=input]:aria-invalid:shadow-field-invalid",
	// the password well (an input group)
	"**:data-[slot=input-group]:h-[50px] **:data-[slot=input-group-addon]:mr-1.5 **:data-[slot=input-group]:rounded-2xl **:data-[slot=input-group]:[corner-shape:squircle] **:data-[slot=input-group-control]:pl-5 md:**:data-[slot=input-group-control]:text-[14.5px] **:data-[slot=input-group-control]:placeholder:text-muted-foreground",
	"dark:**:data-[slot=input-group]:bg-white/[0.02] dark:**:data-[slot=input-group]:shadow-[inset_0_0_0_0.5px_#ffffff14]",
	"dark:**:data-[slot=input-group]:has-[[data-slot=input-group-control]:focus-visible]:bg-white/[0.04] dark:**:data-[slot=input-group]:has-[[data-slot=input-group-control]:focus-visible]:shadow-[inset_0_0_0_0.5px_#ffffff40] dark:**:data-[slot=input-group]:has-[[aria-invalid=true]]:shadow-field-invalid",
	// one-time code wells
	"**:data-[slot=input-otp-slot]:rounded-[18px] dark:**:data-[slot=input-otp-slot]:bg-white/[0.02] dark:**:data-[slot=input-otp-slot]:shadow-[inset_0_0_0_0.5px_#ffffff14] dark:**:data-[slot=input-otp-slot]:data-[active=true]:shadow-[inset_0_0_0_0.5px_#ffffff40]",
	// "or with email"
	"**:data-[slot=field-separator]:text-muted-foreground dark:**:data-[slot=field-separator-content]:bg-black **:data-[slot=field-separator-content]:text-muted-foreground dark:**:data-[slot=separator]:bg-white/10",
);

/** The full-width actions: the one primary (white, with an arrow) and the quiet ghost beside it. */
export const authButton = {
	primary:
		"g2 h-[50px] rounded-2xl text-[14.5px] font-semibold dark:bg-[linear-gradient(180deg,#fff,#e4e4e7)] dark:text-black dark:hover:brightness-95",
	ghost:
		"g2 h-[50px] rounded-2xl text-[14.5px] font-medium dark:bg-white/[0.03] text-foreground dark:shadow-[inset_0_0_0_0.5px_#ffffff1c] dark:hover:bg-white/[0.06]",
};

/** The screen's one submit button. */
export function SubmitButton({
	children,
	className,
	...props
}: Omit<ComponentProps<typeof Button>, "type" | "variant" | "size">) {
	return (
		<Button
			type="submit"
			size="lg"
			className={cn(authButton.primary, className)}
			{...props}
		>
			{children}
			<Icon name="arrow-right" size={16} strokeWidth={1.8} />
		</Button>
	);
}

/** The ring and the name, top-left over the scene. */
function Logo({ className }: { className?: string }) {
	return (
		<span
			className={cn("flex h-7 items-center gap-2.5", className)}
			role="img"
			aria-label={brand.name}
		>
			<OrbitMark size={22} />
			<span
				aria-hidden="true"
				className="font-bold text-[18px] tracking-[-0.03em]"
			>
				{brand.name}
			</span>
		</span>
	);
}

type AuthLayoutProps = {
	scenes: SceneSet;
	children: ReactNode;
};

// No card round the form: it sits on the plain black page on the right, and the painted scene
// fills the left with the logo top-left and the agent's card bottom-left. Below the split
// breakpoint the scene is a band at the top.
export function AuthLayout({ scenes, children }: AuthLayoutProps) {
	const scene = useScene(scenes);
	const art = sceneArt[scenes];
	// the frame holds the sky's colour until the picture is chosen and decoded, then it fades in
	const picture = (size: "wide" | "narrow") =>
		scene ? <ScenePicture key={scene} src={sceneUrl(scene, size)} /> : null;
	return (
		<div className="relative flex min-h-dvh flex-col overflow-x-clip bg-background pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] text-foreground dark:bg-black split:flex-row">
			<div
				aria-hidden="true"
				// the picture ends where the form column starts, so none of it shows behind the form
				className="scene-sky absolute inset-y-0 right-[640px] left-0 hidden [mask-image:linear-gradient(270deg,transparent_0%,#000_24%)] after:absolute after:inset-0 after:bg-[linear-gradient(180deg,#0000_55%,#000c_100%)] split:block"
			>
				{picture("wide")}
				<Logo className="absolute top-8 left-10 z-10 text-white [text-shadow:0_1px_8px_var(--shade-66)]" />
				<div className="absolute bottom-12 left-10 z-10">
					<SceneCard
						character={art.character}
						state={art.state}
						title={art.title}
						line={art.line}
					/>
				</div>
			</div>

			<div
				aria-hidden="true"
				className="scene-band scene-sky relative h-[240px] flex-none mask-b-from-50% split:hidden"
			>
				{/* the band is never wider than the split width, so a phone loads the smaller plate */}
				{picture("narrow")}
				<Logo className="absolute top-[max(48px,calc(env(safe-area-inset-top)+12px))] left-[22px] text-on-scene [text-shadow:0_1px_8px_var(--shade-66)]" />
			</div>

			<div className="-mt-10 relative z-10 flex flex-1 flex-col px-[22px] pb-6 split:mt-0 split:ml-auto split:w-[640px] split:flex-none split:px-14 split:pt-8 split:pb-7">
				<main
					className={cn(
						"flex w-full flex-1 flex-col split:mx-auto split:my-auto split:max-w-[400px] split:flex-none split:py-10",
						fieldStyles,
					)}
				>
					{children}
				</main>
				<footer className="mt-8 flex gap-[18px] text-[12.5px] text-muted-foreground split:mt-0">
					<span className="flex-1">
						© {new Date().getFullYear()} {brand.name}
					</span>
					<a
						href={brand.privacyUrl}
						className="tap-target relative text-inherit no-underline hover:text-foreground"
					>
						Privacy
					</a>
					<a
						href={brand.termsUrl}
						className="tap-target relative text-inherit no-underline hover:text-foreground"
					>
						Terms
					</a>
				</footer>
			</div>
		</div>
	);
}

/**
 * A scene's picture, faded in once decoded so it never paints in strips. Lazy, so the layer hidden
 * at this width (wide or narrow) is never fetched.
 */
export function ScenePicture({ src }: { src: string }) {
	const [loaded, setLoaded] = useState(false);
	return (
		<img
			src={src}
			alt=""
			loading="lazy"
			data-loaded={loaded || undefined}
			onLoad={(e) =>
				e.currentTarget
					.decode()
					// a picture that won't decode still shows: the browser paints it as it can
					.catch(() => {})
					.then(() => setLoaded(true))
			}
			className="absolute inset-0 size-full object-cover object-[center_58%] opacity-0 transition-opacity duration-160 ease-finish data-[loaded]:opacity-100"
		/>
	);
}

const stack = "flex flex-col gap-[18px]";

/** A screen that takes input. The handler gets the form's fields; the browser never posts it. */
export function AuthForm({
	label,
	onSubmit,
	children,
}: {
	label: string;
	onSubmit?: (data: FormData) => void;
	children: ReactNode;
}) {
	const submit = (e: FormEvent<HTMLFormElement>) => {
		e.preventDefault();
		onSubmit?.(new FormData(e.currentTarget));
	};
	return (
		// method="post": a submit before hydration must never put a password in the URL.
		<form
			aria-label={label}
			className={stack}
			method="post"
			onSubmit={submit}
			noValidate
		>
			{children}
		</form>
	);
}

/** What went wrong, said where the person is looking. */
export function FormError({ message }: { message?: string | null }) {
	if (!message) return null;
	return (
		<Alert variant="destructive">
			<StatusMark mark="error" size={18} />
			<AlertDescription className="text-foreground">{message}</AlertDescription>
		</Alert>
	);
}

/** A quiet confirmation, such as "check your inbox". */
export function FormNote({ children }: { children?: ReactNode }) {
	if (!children) return null;
	return (
		<div aria-live="polite" className={alertVariants()}>
			<StatusMark mark="info" size={18} />
			<AlertDescription>{children}</AlertDescription>
		</div>
	);
}

/** A screen that reports where the person stands. */
export function AuthStatus({
	label,
	alert,
	children,
}: {
	label: string;
	alert?: boolean;
	children: ReactNode;
}) {
	return (
		<section
			role={alert ? "alert" : "status"}
			aria-label={label}
			className={stack}
		>
			{children}
		</section>
	);
}

export function Title({ children }: { children: ReactNode }) {
	return (
		<h1 className="m-0 text-balance font-medium text-[30px] leading-[1.1] tracking-[-0.035em] split:text-[36px] dark:text-white">
			{children}
		</h1>
	);
}

export function Lead({ children }: { children: ReactNode }) {
	return (
		<p className="-mt-1 mb-2.5 text-[15.5px] text-muted-foreground leading-normal">
			{children}
		</p>
	);
}

/** The quiet line under a form: "New to oryxa? Create an account". */
export function Aside({ children }: { children: ReactNode }) {
	return (
		<p className="m-0 mt-1 text-center text-[13.5px] text-muted-foreground">
			{children}
		</p>
	);
}

export function TextLink({
	tone = "strong",
	className,
	...props
}: LinkProps & {
	tone?: "strong" | "muted";
	className?: string;
	children: ReactNode;
}) {
	return (
		<Link
			className={cn(
				"tap-target relative no-underline hover:underline",
				tone === "strong"
					? "font-label text-foreground"
					: "text-muted-foreground",
				className,
			)}
			{...props}
		/>
	);
}

const statusTones = {
	neutral:
		"bg-raised text-foreground shadow-tile dark:bg-white/[0.04] dark:shadow-[inset_0_0_0_0.5px_#ffffff1c]",
	ok: "bg-ok-soft text-ok-text shadow-ring-ok",
	danger: "bg-danger-soft text-danger-text shadow-ring-danger",
};

/** The tile at the top of a status screen ("Check your inbox", "Email verified"). */
export function StatusIcon({
	icon,
	tone = "neutral",
}: {
	icon: IconName;
	tone?: keyof typeof statusTones;
}) {
	return (
		<span
			className={cn(
				"grid size-12 place-items-center rounded-[14px]",
				statusTones[tone],
			)}
		>
			<Icon name={icon} size={22} strokeWidth={tone === "ok" ? 2.2 : 1.7} />
		</span>
	);
}

/** The frosted pill on the scene: a character and a short line, never live data. */
export function SceneCard({
	character,
	state,
	title,
	line,
}: {
	character: AvatarId;
	state: AvatarState;
	title: string;
	line: string;
}) {
	// always on the dark painting, so its colours don't follow the theme
	return (
		<div className="g2 flex items-center gap-3 rounded-2xl bg-[#1c1c1fb8] py-2 pr-5 pl-2 shadow-[inset_0_0_0_0.5px_#ffffff12,0_8px_24px_-12px_#000000cc] backdrop-blur-[24px] backdrop-saturate-[1.4]">
			<AgentAvatar character={character} state={state} size={44} />
			<div className="text-[13px]">
				<b className="block font-semibold text-[14px] text-white">{title}</b>
				<span className="text-[#a1a1a6]">{line}</span>
			</div>
		</div>
	);
}
