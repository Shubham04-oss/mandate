import { createContext, type ReactNode, useContext } from "react";
import { createPortal } from "react-dom";

/** Where a page puts its own title controls in the app's header, in place of the page title. */
export const HeaderSlot = createContext<HTMLElement | null>(null);

/** Renders into the header's slot; nothing until the header has mounted it. */
export function InHeader({ children }: { children: ReactNode }) {
	const node = useContext(HeaderSlot);
	return node ? createPortal(children, node) : null;
}
