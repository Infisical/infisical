import { useSearch } from "@tanstack/react-router";

import { INFRA_STACK_COPY } from "@app/hooks/api/infraManager";

import { useProjectScope } from "../../access/project/scope";
import { ProjectGeneralSettings } from "../../project/SettingsPage/general";
import { ProjectSettingsLayout } from "../../project/SettingsPage/layout";
import { InfraVariablesPage } from "../InfraVariablesPage/InfraVariablesPage";
import { infraHref } from "../resources/shared";
import { AwsCredentialsSettings } from "./aws-credentials";
import { ExecutionSettings } from "./execution";
import { VersionControlSettings } from "./version-control";

const SharedVariablesSettings = () => <InfraVariablesPage embedded />;

export const InfraSettingsPage = () => {
  const { selectedTab, connectionId } = useSearch({
    from: "/v4/organizations/$orgId/projects/infra-management/$projectId/settings"
  });
  const { orgId, projectId } = useProjectScope();
  return (
    <ProjectSettingsLayout
      key={projectId}
      tabs={[
        { key: "tab-project-general", name: "General", Body: ProjectGeneralSettings },
        {
          key: "tab-execution",
          name: "Execution",
          description: "The gateway that runs every stack in this project.",
          Body: ExecutionSettings
        },
        {
          key: "tab-version-control",
          name: "Version control",
          description: "The repository every stack in this project reads its configuration from.",
          Body: VersionControlSettings
        },
        {
          key: "tab-cloud-credentials",
          name: "Cloud credentials",
          description: "Short-lived cloud credentials runs get when they start.",
          Body: AwsCredentialsSettings
        },
        {
          key: "tab-shared-variables",
          name: "Shared variables",
          description: INFRA_STACK_COPY.projectVariablesDescription,
          Body: SharedVariablesSettings
        }
      ]}
      selectedTab={selectedTab ?? (connectionId ? "tab-version-control" : "tab-project-general")}
      generalHref={infraHref(orgId, projectId, "/settings?selectedTab=tab-project-general")}
    />
  );
};
