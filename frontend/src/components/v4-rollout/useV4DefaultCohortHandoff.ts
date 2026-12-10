import { useEffect } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";

import { isDefaultedToV4 } from "@app/helpers/v4AppFlag";
import { toV4Href } from "@app/helpers/v4Bridge";
import { useV4Flags } from "@app/helpers/v4Flags";

// Route guards hand off to v4 from the cached flag, so this only covers the load where the
// default-to-v4 flag first arrives.
export const useV4DefaultCohortHandoff = () => {
  const { defaultCohort } = useV4Flags();
  const navigate = useNavigate();
  const href = useLocation({ select: (location) => location.href });

  useEffect(() => {
    if (!defaultCohort || !isDefaultedToV4()) return;
    const v4Href = toV4Href(href);
    if (v4Href !== href) navigate({ href: v4Href, replace: true });
  }, [defaultCohort]);
};
