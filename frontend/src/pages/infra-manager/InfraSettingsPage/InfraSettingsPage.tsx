import { ReactNode } from "react";
import { useSearch } from "@tanstack/react-router";
import { SettingsIcon } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import { PageHeader, Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from "@app/components/v3";
import { useProject } from "@app/context";
import { useInfraProject } from "@app/hooks/api/infraManager";
import { ProjectType } from "@app/hooks/api/projects/types";
import { ProjectGeneralTab } from "@app/pages/project/SettingsPage/components/ProjectGeneralTab";

import { InfraLoadError } from "../components/InfraLoadError";
import { InfraVariablesPage } from "../InfraVariablesPage/InfraVariablesPage";
import { AwsCredentialsSection } from "./components/AwsCredentialsSection";
import { ExecutionSection } from "./components/ExecutionSection";
import { VersionControlSection } from "./components/VersionControlSection";

export const InfraSettingsPage = () => {
  const { projectId } = useProject();
  const { connectionId, connectionName, selectedTab } = useSearch({
    from: "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/infra-management/$projectId/_infra-manager-layout/settings"
  });
  const createdConnection = connectionId ? { id: connectionId, name: connectionName ?? "" } : null;
  const { isPending, settingsLoadError: loadError } = useInfraProject(projectId, null);
  // The forms read their initial values once, and one built from settings that are loading or failed to load would
  // save defaults over the real ones.
  const guarded = (form: ReactNode) => {
    if (isPending) return <Skeleton className="h-48 w-full" />;
    return loadError ? <InfraLoadError message={loadError} /> : form;
  };

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col">
      <PageTitle title="Settings" />
      <PageHeader
        scope={ProjectType.InfraManager}
        icon={SettingsIcon}
        title="Settings"
        description="The gateway, repository and shared variables every stack in this project uses."
      />
      <Tabs defaultValue={selectedTab ?? (createdConnection ? "version-control" : "general")}>
        <TabsList>
          <TabsTrigger value="general">General</TabsTrigger>
          <TabsTrigger value="execution">Execution</TabsTrigger>
          <TabsTrigger value="version-control">Version Control</TabsTrigger>
          <TabsTrigger value="cloud-credentials">Cloud Credentials</TabsTrigger>
          <TabsTrigger value="shared-variables">Shared Variables</TabsTrigger>
        </TabsList>
        <TabsContent value="execution">{guarded(<ExecutionSection key={projectId} />)}</TabsContent>
        <TabsContent value="version-control">
          {guarded(<VersionControlSection key={projectId} createdConnection={createdConnection} />)}
        </TabsContent>
        <TabsContent value="cloud-credentials">
          <AwsCredentialsSection key={projectId} />
        </TabsContent>
        <TabsContent value="shared-variables">
          <InfraVariablesPage embedded />
        </TabsContent>
        <TabsContent value="general">
          <ProjectGeneralTab />
        </TabsContent>
      </Tabs>
    </div>
  );
};
