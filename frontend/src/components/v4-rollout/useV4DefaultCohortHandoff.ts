import { useEffect } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";

import { isDefaultedToV4, isV4Enforced } from "@app/helpers/v4AppFlag";
import { holdsClassicPass, toV4Href } from "@app/helpers/v4Bridge";
import { useV4Flags } from "@app/helpers/v4Flags";

// Route guards hand off to v4 from the cached flag; this covers the load where the flag first arrives.
// Past this window the person may be mid-edit, so the route guard moves them on their next navigation.
const HANDOFF_WINDOW_MS = 3000;

export const useV4DefaultCohortHandoff = () => {
  const { defaultCohort } = useV4Flags();
  const navigate = useNavigate();
  const href = useLocation({ select: (location) => location.href });

  useEffect(() => {
    if (!defaultCohort || performance.now() > HANDOFF_WINDOW_MS) return;
    if (!isDefaultedToV4() && (!isV4Enforced() || holdsClassicPass(href))) return;
    const v4Href = toV4Href(href);
    if (v4Href !== href) navigate({ href: v4Href, replace: true });
  }, [defaultCohort, href, navigate]);
};
