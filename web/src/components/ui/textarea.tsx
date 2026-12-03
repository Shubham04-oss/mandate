import { cn } from "cn";
import type * as React from "react";

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
	return (
		<textarea
			data-slot="textarea"
			className={cn(
				// many lines: a large smooth radius rather than a pill, and the same hairline as a field
				"g2 flex field-sizing-content min-h-16 w-full rounded-2xl border-0 bg-canvas px-3.5 py-2.5 text-ui shadow-field transition-[box-shadow] duration-140 ease-finish outline-none max-md:text-[16px] placeholder:text-muted-foreground focus-visible:shadow-field-focus disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:shadow-field-invalid",
				className,
			)}
			{...props}
		/>
	);
}

export { Textarea };
