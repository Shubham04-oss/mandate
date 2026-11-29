import type { IconName } from "#/components/icons/icon.tsx";

// What the v1 tools can do (read a page, submit a form); each fills the box with a start to finish.
export const starters: {
	title: string;
	meta: string;
	icon: IconName;
	prompt: string;
}[] = [
	{
		title: "Sum up a web page",
		meta: "Reads it as you",
		icon: "link",
		prompt: "Sum up this page: ",
	},
	{
		title: "Fill in a form for me",
		meta: "Asks before it sends",
		icon: "laptop",
		prompt: "Fill in this form for me: ",
	},
	{
		title: "Find something on a site",
		meta: "Reads it as you",
		icon: "search",
		prompt: "Find this on ",
	},
	{
		title: "Compare two pages",
		meta: "Reads both as you",
		icon: "copy",
		prompt: "Compare these two pages: ",
	},
];
