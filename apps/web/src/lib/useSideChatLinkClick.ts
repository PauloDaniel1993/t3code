import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import type { MouseEvent } from "react";

import { readThreadShell } from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";
import { useOwnerWindow } from "./ownerWindow";
import { resolveThreadOpenRoute } from "./sideChatPane";

/** For a thread's link: a side chat opens as a tab beside its parent, not as its own page. */
export function useSideChatLinkClick(threadRef: ScopedThreadRef) {
  const navigate = useNavigate();
  const view = useOwnerWindow();
  return (event: MouseEvent) => {
    const shell = readThreadShell(threadRef);
    if (shell?.lineage.sideChat !== true || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(resolveThreadOpenRoute(threadRef, shell, view !== window)),
    });
  };
}
