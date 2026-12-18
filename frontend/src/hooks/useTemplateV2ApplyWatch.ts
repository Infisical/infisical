import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  TEMPLATE_V2_APPLY_WATCH_MS,
  templateV2ApplyWatchFor,
  TTemplateV2ApplyWatch
} from "@app/helpers/projectTemplateV2";
import { projectTemplateV2Keys } from "@app/hooks/api/projectTemplatesV2/queries";
import {
  ProjectTemplateV2LinkStatus,
  type TProjectTemplateV2LinkedProject
} from "@app/hooks/api/projectTemplatesV2/types";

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

// Clears a project's cached environments, roles and members once an apply this page started finishes there, since the
// apply request itself returned long before. Any query whose key names the project counts.
export const useRefreshAppliedProjects = (
  projects: TProjectTemplateV2LinkedProject[] | undefined,
  watch: TTemplateV2ApplyWatch
) => {
  const queryClient = useQueryClient();
  const refreshed = useRef(new Set<string>());

  useEffect(() => {
    projects?.forEach((project) => {
      const watched = watch[project.projectId];
      const settledAt = `${project.projectId}:${project.updatedAt}`;
      if (
        !watched ||
        project.updatedAt === watched.updatedAt ||
        project.status === ProjectTemplateV2LinkStatus.Pending ||
        refreshed.current.has(settledAt)
      )
        return;
      refreshed.current.add(settledAt);
      queryClient
        .invalidateQueries({
          predicate: (query) =>
            query.queryKey[0] !== projectTemplateV2Keys.all[0] &&
            JSON.stringify(query.queryKey).includes(project.projectId)
        })
        .catch(() => undefined);
    });
  }, [projects, watch, queryClient]);
};
