import { getRouteApi } from "@tanstack/react-router";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { CodeInput } from "#/components/auth/parts.tsx";
import {
	Quiet,
	SettingRow,
	SettingsCard,
	SettingsGroup,
	SettingsHeader,
} from "#/components/settings/parts.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import {
	ApiError,
	api,
	type Channel,
	type PhoneKind,
} from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import { OTP_LENGTH } from "#/lib/otp.ts";
import {
	isPhone,
	normalizePhone,
	type PhoneProblem,
	phoneEnding,
	phoneProblem,
} from "#/lib/phone.ts";
import { ifServed, isUnserved } from "#/lib/served.ts";

const appRoute = getRouteApi("/_app");

const CHANNELS = "/v1/channels";
const kinds: PhoneKind[] = ["whatsapp", "sms"];
const names: Record<PhoneKind, string> = { whatsapp: "WhatsApp", sms: "SMS" };

/**
 * WhatsApp and SMS: an org admin turns each on for everyone; each person links their own number
 * with a code the core texts to it, so the core knows who is speaking. The number and the code
 * stay in this page's memory, never in the address, storage or analytics.
 */
export function PhoneSection() {
	const { me } = appRoute.useLoaderData();
	const [list, setList] = useState<Channel[] | null | "off" | "failed">(null);
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		// the core mounts the channel routes only where channels are configured; a 404 is asked once
		const r = await ifServed(CHANNELS, api.channels.list);
		setList(r ? r.channels : isUnserved(CHANNELS) ? "off" : "failed");
	}, []);
	useEffect(() => {
		void refresh();
	}, [refresh]);

	const channel = (kind: PhoneKind): Channel =>
		(Array.isArray(list) && list.find((c) => c.kind === kind)) || {
			kind,
			enabled: false,
			linked: false,
		};

	const run = async (kind: PhoneKind, go: () => Promise<unknown>) => {
		setBusy(true);
		setProblem(null);
		try {
			await go();
		} catch (e) {
			// someone turned it on a moment earlier: the refresh shows it on
			if (!(e instanceof ApiError && e.code === "installed"))
				setProblem(phoneProblem(e, names[kind]).text);
		} finally {
			setBusy(false);
			void refresh();
		}
	};

	const enabled = kinds.filter((k) => channel(k).enabled);

	return (
		<div className="flex flex-col gap-6">
			<SettingsHeader eyebrow="Connections" title="WhatsApp and SMS">
				Text your agent from your phone, and get asks for your OK there. Your
				agent's access stays the same as on the web.
			</SettingsHeader>
			{list === null ? (
				<Quiet>Loading…</Quiet>
			) : list === "off" ? (
				<Quiet>
					WhatsApp and SMS aren't set up for {brand.name} yet.{" "}
					{me.is_admin
						? "Once they are, you can turn them on for everyone here."
						: "Once they are, an org admin turns them on, then you can link your number here."}
				</Quiet>
			) : list === "failed" ? (
				<div className="flex flex-wrap items-center gap-3">
					<Quiet>WhatsApp and SMS couldn't be loaded.</Quiet>
					<Button
						size="sm"
						variant="outline"
						onClick={() => {
							setList(null);
							void refresh();
						}}
					>
						Try again
					</Button>
				</div>
			) : (
				<>
					<SettingsGroup id="phone-org-h" title="Your organization">
						<SettingsCard>
							{kinds.map((kind) => {
								const c = channel(kind);
								const name = names[kind];
								return (
									<SettingRow
										key={kind}
										title={c.enabled ? `${name} is on` : name}
										description={
											c.enabled
												? `People who link their number can text their agent on ${name}.`
												: me.is_admin
													? "Off. Turn it on for everyone here; each person then links their own number."
													: `Off. An org admin turns ${name} on first.`
										}
										control={
											!me.is_admin ? null : c.enabled && c.installation ? (
												<Button
													size="sm"
													variant="ghost"
													disabled={busy}
													aria-label={`Turn off ${name}`}
													onClick={() => {
														const id = c.installation?.id;
														if (id)
															void run(kind, () => api.channels.remove(id));
													}}
												>
													Turn off
												</Button>
											) : (
												<Button
													size="sm"
													disabled={busy}
													aria-label={`Turn on ${name}`}
													onClick={() =>
														void run(kind, () => api.channels.enable(kind))
													}
												>
													Turn on
												</Button>
											)
										}
									/>
								);
							})}
						</SettingsCard>
					</SettingsGroup>
					{enabled.length > 0 ? (
						<SettingsGroup id="phone-you-h" title="You">
							<SettingsCard>
								{enabled.map((kind) => (
									<YourNumber
										key={kind}
										kind={kind}
										linked={channel(kind).linked}
										ending={channel(kind).ending}
										onChanged={refresh}
									/>
								))}
							</SettingsCard>
						</SettingsGroup>
					) : null}
				</>
			)}
			{problem ? (
				<p role="alert" className="m-0 text-meta text-danger-foreground">
					{problem}
				</p>
			) : null}
		</div>
	);
}

type Step =
	| { at: "idle" }
	| { at: "number" }
	| { at: "code"; phone: string; pending: string };

/** Your number on one channel: link it with a texted code, or unlink it. */
function YourNumber({
	kind,
	linked,
	ending,
	onChanged,
}: {
	kind: PhoneKind;
	linked: boolean;
	/** The last four digits the core gives of your linked number. */
	ending?: string;
	onChanged: () => Promise<void>;
}) {
	const name = names[kind];
	const [step, setStep] = useState<Step>({ at: "idle" });
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<PhoneProblem | null>(null);
	const [note, setNote] = useState<string | null>(null);
	// the core serves no link for this channel here (SMS while it's halted, or no Twilio)
	const [off, setOff] = useState(false);

	const attempt = async (go: () => Promise<void>) => {
		setBusy(true);
		setProblem(null);
		setNote(null);
		try {
			await go();
		} catch (e) {
			const p = phoneProblem(e, name);
			if (p.off) {
				setOff(true);
				setStep({ at: "idle" });
				return;
			}
			if (p.restart) setStep({ at: "number" });
			setProblem(p);
		} finally {
			setBusy(false);
		}
	};

	const sendTo = (phone: string, again: boolean) =>
		attempt(async () => {
			const { pending } = await api.channels.linkPhone(kind, phone);
			setStep({ at: "code", phone, pending });
			if (again) setNote("We sent a new code.");
		});

	const send = (e: FormEvent<HTMLFormElement>) => {
		e.preventDefault();
		if (busy) return;
		const phone = normalizePhone(typed);
		if (!isPhone(phone)) {
			setNote(null);
			setProblem({
				text: phone
					? "Enter the number with its country code, like +44 7700 900123."
					: "Enter your phone number.",
				field: true,
			});
			return;
		}
		void sendTo(phone, false);
	};

	const verify = (e: FormEvent<HTMLFormElement>) => {
		e.preventDefault();
		if (busy || step.at !== "code") return;
		const code = String(new FormData(e.currentTarget).get("code") ?? "");
		if (code.length !== OTP_LENGTH) {
			setNote(null);
			setProblem({ text: "Enter the 6-digit code." });
			return;
		}
		const { phone, pending } = step;
		void attempt(async () => {
			await api.channels.verifyPhone(kind, pending, code);
			setStep({ at: "idle" });
			setTyped("");
			setNote(`Your ${name} number ending ${phoneEnding(phone)} is linked.`);
			await onChanged();
		});
	};

	const unlink = () =>
		attempt(async () => {
			try {
				await api.channels.unlink(kind);
			} catch (e) {
				// unlinked already, here or elsewhere: the refresh shows it
				if (!(e instanceof ApiError && e.status === 404)) throw e;
			}
			await onChanged();
		});

	const close = () => {
		setStep({ at: "idle" });
		setTyped("");
		setProblem(null);
		setNote(null);
	};

	const open = !linked && !off && step.at !== "idle";
	const problemId = `${kind}-problem`;
	const messages = problem ? (
		<p
			id={problemId}
			role="alert"
			className="m-0 text-meta text-danger-foreground"
		>
			{problem.text}
		</p>
	) : note ? (
		<output className="m-0 block text-meta text-soft-foreground">{note}</output>
	) : null;

	return (
		<>
			<SettingRow
				title={`Your ${name} number`}
				description={
					off
						? `${name} isn't set up for ${brand.name} yet.`
						: linked
							? ending
								? `Linked to the number ending ${ending}. Messages from it run as you.`
								: "Linked. Messages from your number run as you."
							: "Link your number once, so your messages there run as you."
				}
				control={
					off || open ? null : linked ? (
						<Button
							size="sm"
							variant="outline"
							disabled={busy}
							aria-label={`Unlink your ${name} number`}
							onClick={() => void unlink()}
						>
							Unlink
						</Button>
					) : (
						<Button
							size="sm"
							disabled={busy}
							aria-label={`Link your ${name} number`}
							onClick={() => {
								close();
								setStep({ at: "number" });
							}}
						>
							Link number
						</Button>
					)
				}
			/>
			{open ? (
				<li className="border-border border-t-[0.5px] px-5 py-3.5">
					{step.at === "code" ? (
						<form onSubmit={verify} className="flex flex-col gap-3">
							<div className="flex flex-col gap-2">
								<label
									htmlFor={`${kind}-code`}
									className="font-semibold text-ui"
								>
									Code
								</label>
								<p className="m-0 text-meta text-muted-foreground leading-normal">
									Enter the 6-digit code we texted to the number ending{" "}
									{phoneEnding(step.phone)}. It works for 10 minutes.
								</p>
								<div className="max-w-[320px]">
									{/* a new code starts with empty wells */}
									<CodeInput
										key={step.pending}
										id={`${kind}-code`}
										label={`6-digit code for ${name}`}
										autoFocus
									/>
								</div>
							</div>
							{messages}
							<div className="flex flex-wrap gap-2">
								<Button type="submit" size="sm" disabled={busy}>
									Verify
								</Button>
								<Button
									type="button"
									size="sm"
									variant="ghost"
									disabled={busy}
									onClick={() => void sendTo(step.phone, true)}
								>
									Send a new code
								</Button>
								<Button
									type="button"
									size="sm"
									variant="ghost"
									disabled={busy}
									onClick={() => {
										setProblem(null);
										setNote(null);
										setStep({ at: "number" });
									}}
								>
									Use another number
								</Button>
							</div>
						</form>
					) : (
						<form onSubmit={send} noValidate className="flex flex-col gap-3">
							<div className="flex flex-col gap-2">
								<label
									htmlFor={`${kind}-phone`}
									className="font-semibold text-ui"
								>
									Phone number
								</label>
								<Input
									id={`${kind}-phone`}
									type="tel"
									inputMode="tel"
									autoComplete="tel"
									autoFocus
									placeholder="+44 7700 900123"
									value={typed}
									aria-invalid={problem?.field || undefined}
									aria-describedby={`${kind}-phone-hint${problem ? ` ${problemId}` : ""}`}
									onChange={(e) => setTyped(e.target.value)}
									className="h-10 max-w-[320px]"
								/>
								<p
									id={`${kind}-phone-hint`}
									className="m-0 text-meta text-muted-foreground"
								>
									With the country code. We text a 6-digit code to it by SMS.
								</p>
							</div>
							{messages}
							<div className="flex flex-wrap gap-2">
								<Button type="submit" size="sm" disabled={busy}>
									Send code
								</Button>
								<Button
									type="button"
									size="sm"
									variant="ghost"
									disabled={busy}
									onClick={close}
								>
									Cancel
								</Button>
							</div>
						</form>
					)}
				</li>
			) : messages ? (
				<li className="border-border border-t-[0.5px] px-5 py-3">{messages}</li>
			) : null}
		</>
	);
}
