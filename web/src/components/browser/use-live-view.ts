import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "#/lib/api/index.ts";

/**
 * How long to wait before reconnecting after `failures` drops in a row, or null to stop and let the
 * person try again: each attempt mints a new live view address, so a stream that can't connect
 * mustn't loop.
 */
export function retryDelay(failures: number): number | null {
	return failures >= 1 && failures <= 3 ? 1000 * 2 ** (failures - 1) : null;
}

/**
 * A browser's live view address while it is open: asked for once, again after a drop with a
 * growing pause, and not after a few drops in a row until the person tries again. The address is a
 * 5-minute credential, kept in memory only.
 */
export function useLiveView(id: string, ended: boolean, refresh: () => void) {
	const [url, setUrl] = useState<string | null>(null);
	const [problem, setProblem] = useState<string | null>(null);
	const [stalled, setStalled] = useState(false);
	const failures = useRef(0);
	const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	const connect = useCallback(async () => {
		setUrl(null);
		try {
			const live = await api.browser.live(id);
			setUrl(live.url);
			setProblem(null);
		} catch (e) {
			setProblem(
				e instanceof ApiError
					? e.message
					: "The live view couldn't start. Try again in a moment.",
			);
			refresh();
		}
	}, [id, refresh]);

	useEffect(() => {
		if (!ended) void connect();
	}, [ended, connect]);
	useEffect(() => () => clearTimeout(retry.current), []);

	const lost = useCallback(() => {
		failures.current += 1;
		const wait = retryDelay(failures.current);
		setUrl(null);
		if (wait === null) {
			setStalled(true);
			return;
		}
		retry.current = setTimeout(() => void connect(), wait);
	}, [connect]);
	const live = useCallback(() => {
		failures.current = 0;
	}, []);
	const tryAgain = () => {
		failures.current = 0;
		setStalled(false);
		setProblem(null);
		void connect();
	};
	return {
		url,
		problem,
		stalled,
		/** Whether the last attempt dropped, for the waiting line's words. */
		dropped: failures.current > 0,
		lost,
		live,
		tryAgain,
	};
}
