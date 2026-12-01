import { createCn } from "cn/config";

// Teach the merger the Finish theme's names; unknown text-* would otherwise read as a colour and
// knock out the ink on the same element. tsconfig maps "cn" here, so every import picks it up.
export const cn = createCn({
	extend: {
		classGroups: {
			"font-size": [
				{
					text: [
						"micro",
						"meta",
						"ui",
						"body",
						"read",
						"title",
						"display",
						"hero",
					],
				},
			],
			"font-weight": [{ font: ["label"] }],
			shadow: [
				{
					shadow: [
						"hair",
						"ring",
						"ring-strong",
						"ring-sea",
						"ring-gold",
						"ring-ok",
						"ring-danger",
						"overlay",
						"dialog",
						"composer-focus",
						"app-tile",
						"raised",
						"press",
						"card",
						"card-hover",
						"tile",
						"field",
						"field-focus",
						"field-invalid",
					],
				},
			],
			rounded: [{ rounded: ["item", "row", "section", "card", "window"] }],
		},
	},
});
