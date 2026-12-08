import {
	type ErrorComponentProps,
	Link,
	useRouter,
} from "@tanstack/react-router";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { Button } from "#/components/ui/button.tsx";
import { ApiError } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";

/** A page's data on its way. */
export function PageLoading() {
	return (
		<div className="grid flex-1 place-items-center p-6">
			<StatusMark mark="working" label="Loading" size={18} />
		</div>
	);
}

/** A page whose data wouldn't load, with a way to try again. */
export function PageError({ error }: Pick<ErrorComponentProps, "error">) {
	const router = useRouter();
	// Already on its way to /sign-in: nothing to say meanwhile.
	if (error instanceof ApiError && error.signedOut) return null;
	return (
		<div className="grid flex-1 place-items-center p-6 text-center">
			<div className="flex max-w-sm flex-col items-center gap-3">
				<h2 className="m-0 text-title">This didn't load</h2>
				<p role="alert" className="m-0 text-muted-foreground text-ui">
					{error instanceof ApiError
						? error.message
						: "Something went wrong. Try again."}
				</p>
				<Button onClick={() => router.invalidate()}>Try again</Button>
			</div>
		</div>
	);
}

/** An address with no page behind it: a mistyped or old link, with a way home. */
export function PageNotFound() {
	return (
		<main className="grid min-h-dvh flex-1 place-items-center bg-background p-6 text-center">
			{/* React 19 hoists this into <head>: no route matched, so no route's head() names the tab */}
			<title>{`Page not found · ${brand.name}`}</title>
			<div className="flex max-w-sm flex-col items-center gap-2">
				<h1 className="m-0 text-title">There's no page here</h1>
				<p className="m-0 text-muted-foreground text-ui">
					The link may be old or mistyped.
				</p>
				<Link
					to="/"
					className="mt-2 text-foreground text-ui underline-offset-4 hover:underline"
				>
					Go home
				</Link>
			</div>
		</main>
	);
}
