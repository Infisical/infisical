import { type Project, ProjectType } from "@app/hooks/api/projects/types";

import { RESTRICTED } from "../../access/ui";

export type DeleteProjectStep = "schedule" | "delete";

export const DELETE_CONSEQUENCES: Partial<Record<ProjectType, string>> = {
  [ProjectType.AgentVault]:
    "Running agents and proxies stop working, and its session logs can no longer be viewed."
};

export const isRestorableProject = (project: Pick<Project, "type">) =>
  project.type === ProjectType.SecretManager;

export const firstDeleteStep = (project: Pick<Project, "type">): DeleteProjectStep =>
  isRestorableProject(project) ? "schedule" : "delete";

export const deleteBlockedReason = (
  project: Pick<Project, "hasDeleteProtection">,
  canDelete: boolean
) => {
  if (!canDelete) return RESTRICTED;
  if (project.hasDeleteProtection)
    return "Turn off delete protection before deleting this project.";
  return undefined;
};
