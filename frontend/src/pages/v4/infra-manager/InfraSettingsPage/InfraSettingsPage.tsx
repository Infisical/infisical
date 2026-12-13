import { useSearch } from "@tanstack/react-router";

import { useProjectScope } from "../../access/project/scope";
import { ProjectGeneralSettings } from "../../project/SettingsPage/general";
import { ProjectSettingsLayout } from "../../project/SettingsPage/layout";
import { infraHref } from "../resources/shared";
import { ExecutionSettings } from "./execution";
import { StateStorageSettings } from "./state-storage";
import { VersionControlSettings } from "./version-control";

export const InfraSettingsPage = () => {
  const { selectedTab } = useSearch({
    from: "/v4/organizations/$orgId/projects/infra-management/$projectId/settings"
  });
  const { orgId, projectId } = useProjectScope();
  return (
    <ProjectSettingsLayout
      key={projectId}
      tabs={[
        {
          key: "tab-execution",
          name: "Execution",
          description: "The gateway and engine this project's runs use.",
          Body: ExecutionSettings
        },
        {
          key: "tab-version-control",
          name: "Version control",
          description: "The repository, branch and paths that start runs.",
          Body: VersionControlSettings
        },
        {
          key: "tab-state-storage",
          name: "State storage",
          description: "Keep state in Infisical or bring your own S3 bucket.",
          Body: StateStorageSettings
        },
        { key: "tab-project-general", name: "General", Body: ProjectGeneralSettings }
      ]}
      selectedTab={selectedTab}
      generalHref={infraHref(orgId, projectId, "/settings?selectedTab=tab-project-general")}
    />
  );
};
