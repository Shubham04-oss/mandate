import { useEffect, useId, useRef, useState } from "react";
import { Shimmer } from "#/components/ui/shimmer.tsx";
import type { DcvConnection } from "../../../vendor/dcv/dcv.js";

/** Where the DCV client's decoder workers load their scripts from (public/dcv-sdk). */
const BASE_URL = "/dcv-sdk";

/**
 * How big the remote browser's screen is drawn and where, to fit a box without stretching it.
 * AgentCore's default viewport is 1920x1080.
 */
export function fitScreen(
	box: { width: number; height: number },
	remote = { width: 1920, height: 1080 },
): { scale: number; left: number; top: number } {
	if (box.width <= 0 || box.height <= 0) return { scale: 0, left: 0, top: 0 };
	const scale = Math.min(box.width / remote.width, box.height / remote.height);
	return {
		scale,
		left: (box.width - remote.width * scale) / 2,
		top: (box.height - remote.height * scale) / 2,
	};
}

type Status = "connecting" | "live" | "lost";

/**
 * AgentCore Browser's live view, drawn with Amazon's DCV client inside the page. The address is a
 * 5-minute credential: it's used once to connect and kept nowhere. When the stream drops, `onLost`
 * asks the page for a fresh address.
 */
export function LiveView({
	url,
	onLost,
	onLive,
	className = "aspect-video w-full rounded-section bg-background shadow-ring",
}: {
	url: string;
	onLost: () => void;
	/** The first frame arrived: the stream works. */
	onLive?: () => void;
	/** The frame's size and look; the page's card by default. */
	className?: string;
}) {
	const divId = `dcv-${useId().replaceAll(":", "")}`;
	const box = useRef<HTMLElement>(null);
	const [status, setStatus] = useState<Status>("connecting");
	const lost = useRef(onLost);
	lost.current = onLost;
	const live = useRef(onLive);
	live.current = onLive;

	useEffect(() => {
		let connection: DcvConnection | null = null;
		let gone = false;
		const fail = () => {
			if (gone) return;
			setStatus("lost");
			lost.current();
		};
		setStatus("connecting");
		// 2 MB of client, loaded only once someone opens a live view
		void import("../../../vendor/dcv/dcv.js").then(({ default: dcv }) => {
			if (gone) return;
			dcv.setLogLevel(dcv.LogLevel.ERROR);
			// the address carries its signature as query parameters, which every request must repeat
			const params = () => new URL(url).searchParams;
			dcv.authenticate(url, {
				promptCredentials: () => {},
				httpExtraSearchParams: params,
				error: fail,
				success: (_, [result]) => {
					if (gone || !result?.sessionId || !result.authToken) return fail();
					dcv
						.connect({
							url,
							sessionId: result.sessionId,
							authToken: result.authToken,
							divId,
							baseUrl: BASE_URL,
							observers: { httpExtraSearchParams: params },
							callbacks: {
								firstFrame: () => {
									if (gone) return;
									setStatus("live");
									live.current?.();
								},
								disconnect: fail,
							},
						})
						.then((c) => {
							if (gone) c.disconnect();
							else connection = c;
						}, fail);
				},
			});
		}, fail);
		return () => {
			gone = true;
			connection?.disconnect();
		};
	}, [url, divId]);

	// the remote screen keeps its own size; it's scaled to the box and centred in it
	useEffect(() => {
		const el = box.current;
		if (!el) return;
		const place = () => {
			const display = el.querySelector<HTMLElement>(`#${divId}`);
			if (!display) return;
			const { scale, left, top } = fitScreen(el.getBoundingClientRect());
			Object.assign(display.style, {
				position: "absolute",
				width: "1920px",
				height: "1080px",
				transformOrigin: "top left",
				transform: `scale(${scale})`,
				left: `${left}px`,
				top: `${top}px`,
			});
		};
		const resize = new ResizeObserver(place);
		resize.observe(el);
		const grow = new MutationObserver(place);
		grow.observe(el, { childList: true, subtree: true });
		place();
		return () => {
			resize.disconnect();
			grow.disconnect();
		};
	}, [divId]);

	return (
		<section
			ref={box}
			aria-label="Live view of the browser"
			className={`relative overflow-hidden ${className}`}
		>
			<div id={divId} />
			{/* always present, so screen readers hear each change; empty and click-through while live */}
			<p
				aria-live="polite"
				className="pointer-events-none absolute inset-0 m-0 grid place-items-center text-muted-foreground text-ui"
			>
				{status === "connecting" ? (
					<Shimmer>Connecting to the browser…</Shimmer>
				) : status === "lost" ? (
					<Shimmer>The live view dropped. Reconnecting…</Shimmer>
				) : (
					""
				)}
			</p>
		</section>
	);
}
