import { useEffect, useState } from "react";

import {
  TEMPLATE_V2_APPLY_WATCH_MS,
  templateV2ApplyWatchFor,
  TTemplateV2ApplyWatch
} from "@app/helpers/projectTemplateV2";
import type { TProjectTemplateV2LinkedProject } from "@app/hooks/api/projectTemplatesV2/types";

// Tracks the linked projects this page started applying, so they show as applying until the background run reports
// back. Capture them before sending the apply, since the request refreshes the list.
export const useTemplateV2ApplyWatch = () => {
  const [watch, setWatch] = useState<TTemplateV2ApplyWatch>({});
  const [, setExpired] = useState(0);

  const lastStartedAt = Math.max(0, ...Object.values(watch).map(({ startedAt }) => startedAt));
  useEffect(() => {
    if (!lastStartedAt) return undefined;
    const timer = setTimeout(
      () => setExpired((tick) => tick + 1),
      lastStartedAt + TEMPLATE_V2_APPLY_WATCH_MS - Date.now()
    );
    return () => clearTimeout(timer);
  }, [lastStartedAt]);

  return {
    watch,
    capture: (projects: TProjectTemplateV2LinkedProject[], projectId?: string) =>
      templateV2ApplyWatchFor(
        projects.filter((project) => !projectId || project.projectId === projectId)
      ),
    start: (captured: TTemplateV2ApplyWatch) => setWatch((prev) => ({ ...prev, ...captured }))
  };
};
