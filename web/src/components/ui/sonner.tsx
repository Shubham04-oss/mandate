"use client";

import { cn } from "cn";
import { Toaster as Sonner, type ToasterProps } from "sonner";
import { Icon } from "#/components/icons/icon.tsx";

// Colours come from the theme variables, so the toasts follow `.light` without a theme prop.
const Toaster = ({ ...props }: ToasterProps) => {
	return (
		<Sonner
			className="toaster group"
			icons={{
				success: <Icon name="check-circle" className="size-3.5" />,
				info: <Icon name="info" className="size-3.5" />,
				warning: <Icon name="warning" className="size-3.5" />,
				error: <Icon name="cross-circle" className="size-3.5" />,
				loading: <Icon name="spinner" className="size-3.5 animate-spin" />,
			}}
			style={
				{
					"--normal-bg": "var(--overlay)",
					"--normal-text": "var(--text)",
					"--normal-border": "var(--border-quiet)",
					"--border-radius": "20px",
					"--width": "380px",
				} as React.CSSProperties
			}
			toastOptions={{
				classNames: {
					toast: "cn-toast !min-h-16 !rounded-[18px] g2 rim-glass! !font-sans",
					title: "!text-ui !font-label",
					description: "!text-meta !text-muted-foreground",
				},
			}}
			{...props}
		/>
	);
};

/**
 * A toast with a strip of painted scene on its leading edge, an avatar over it, and one action.
 * Render it with `toast.custom(() => <SceneToast … />)`.
 */
function SceneToast({
	scene,
	avatar,
	title,
	description,
	action,
	className,
}: {
	scene?: string;
	avatar?: string;
	title: string;
	description?: string;
	action?: React.ReactNode;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"relative flex min-h-16 w-[400px] max-w-[calc(100vw-2rem)] items-center gap-3 overflow-hidden rounded-[18px] g2 bg-overlay py-3 pr-3 font-sans text-foreground rim-glass",
				scene ? "pl-[74px]" : "pl-3.5",
				className,
			)}
		>
			{scene && (
				<i
					aria-hidden="true"
					className="scene scene-fade-r scene-dim absolute inset-y-0 left-0 w-24"
					style={{ backgroundImage: `url(${scene})` }}
				/>
			)}
			{avatar && (
				<img
					src={avatar}
					alt=""
					className="absolute top-1/2 left-4 z-10 size-[34px] -translate-y-1/2 rounded-full shadow-[0_0_0_2px_var(--overlay)]"
				/>
			)}
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				<strong className="text-ui font-label">{title}</strong>
				{description && (
					<span className="text-meta text-muted-foreground">{description}</span>
				)}
			</div>
			{action}
		</div>
	);
}

export { Toaster, SceneToast };
