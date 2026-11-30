import { useCallback, useEffect, useState } from "react";
import { ApiError, api, type SettingScope } from "#/lib/api/index.ts";

/**
 * One scope's settings from the core, and a change that shows at once and is put back if the core
 * refuses it (an admin-only setting, or a value it doesn't allow).
 */
export function useSettings(scope: SettingScope) {
	const [values, setValues] = useState<Record<string, unknown> | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let live = true;
		api.settings.list(scope).then(
			(r) => {
				if (live)
					setValues(
						Object.fromEntries(r.settings.map((s) => [s.name, s.value])),
					);
			},
			() => {
				if (live)
					setError("Settings couldn't be loaded. Try again in a moment.");
			},
		);
		return () => {
			live = false;
		};
	}, [scope]);

	const change = useCallback(
		async (name: string, value: string) => {
			// read in the updater, so a second change before the next render sees the first one
			let before: unknown;
			setValues((v) => {
				before = v?.[name];
				return v ? { ...v, [name]: value } : v;
			});
			setError(null);
			try {
				await api.settings.change(scope, name, value);
			} catch (e) {
				// a later change that already replaced this one stays
				setValues((v) =>
					v && v[name] === value ? { ...v, [name]: before } : v,
				);
				setError(
					e instanceof ApiError ? e.message : "That didn't save. Try again.",
				);
			}
		},
		[scope],
	);

	return { values, error, change };
}
