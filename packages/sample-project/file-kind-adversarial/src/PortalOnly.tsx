import { createPortal } from "react-dom";

export const Portal = (props: { children: unknown }) =>
  createPortal(props.children, document.body);
