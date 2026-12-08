/** The side gutters: the artboard's 44px, 16px on a phone. */
export const gutter = "px-4 @min-[800px]:px-11";

/** A person's letter on the artboard's raised face. */
export const face =
	"bg-[linear-gradient(180deg,#3a3a40,#1c1c1f)] font-semibold text-foreground";

/** `.lk`: a quiet text action in a block's head. */
export const quietLink =
	"inline-flex cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent p-0 font-label text-dim-foreground text-ui no-underline outline-none transition-[color] duration-140 ease-finish hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60";

/** A row's hairline above it (`box-shadow: 0 -0.5px 0`), none on the first. */
export const rowLine = "shadow-[0_-0.5px_0_var(--hair)] first:shadow-none";

/** A block's plain line of text: an empty state, a reason, a note. */
export const plain = "m-0 text-muted-foreground text-ui";
