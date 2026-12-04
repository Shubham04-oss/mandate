import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";

const buttonVariants = cva(
	"group/button tap-target relative inline-flex shrink-0 cursor-pointer items-center justify-center rounded-xl g2 border-0 bg-clip-padding font-label whitespace-nowrap no-underline transition-[background-color,box-shadow,color] duration-140 ease-finish outline-none select-none focus-visible:ring-3 focus-visible:ring-ring/50 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
	{
		variants: {
			variant: {
				// the one strong action in a view, with one short press (shadow-press); on dark, the
				// canvas's white gradient with a lit top edge
				default:
					"bg-primary text-primary-foreground shadow-press hover:bg-primary/88 dark:bg-[linear-gradient(180deg,#fff,#e4e4e7)] dark:shadow-[inset_0_1px_0_#fff] dark:hover:brightness-[0.94]",
				// a quiet pill: one hairline, no shadow
				outline:
					"bg-transparent text-foreground shadow-field hover:bg-state-hover aria-expanded:bg-state-hover",
				// a filled pill one step above the page, flat
				secondary:
					"bg-raised text-foreground hover:bg-active aria-expanded:bg-active",
				ghost:
					"bg-transparent text-muted-foreground hover:bg-hover hover:text-foreground aria-expanded:bg-hover",
				destructive:
					"bg-danger-solid text-danger-ink hover:bg-danger-hover focus-visible:ring-danger-solid/40",
				success: "bg-ok-solid text-ok-ink hover:bg-ok-hover",
				// the round close button that sits on a painted scene
				scene:
					"bg-scene-scrim text-on-scene backdrop-blur-[6px] hover:bg-[var(--shade-99)]",
				link: "rounded-none text-foreground underline-offset-4 hover:underline",
			},
			size: {
				default: "h-[34px] gap-1.5 px-3.5 text-ui",
				xs: "h-[26px] gap-1 px-2.5 text-meta [&_svg:not([class*='size-'])]:size-3.5",
				sm: "h-[30px] gap-1.5 px-3 text-meta [&_svg:not([class*='size-'])]:size-3.5",
				// full-width actions on the sign-in pages
				md: "h-11 gap-2 px-5 text-ui",
				lg: "h-[46px] gap-2.5 px-5 text-body",
				icon: "size-8 [&_svg:not([class*='size-'])]:size-[18px]",
				"icon-xs": "size-6 [&_svg:not([class*='size-'])]:size-3.5",
				"icon-sm": "size-7 [&_svg:not([class*='size-'])]:size-3.5",
				"icon-lg": "size-10 [&_svg:not([class*='size-'])]:size-[18px]",
			},
		},
		defaultVariants: {
			variant: "default",
			size: "default",
		},
	},
);

function Button({
	className,
	variant = "default",
	size = "default",
	...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
	return (
		<ButtonPrimitive
			data-slot="button"
			className={cn(buttonVariants({ variant, size, className }))}
			{...props}
		/>
	);
}

export { Button, buttonVariants };
