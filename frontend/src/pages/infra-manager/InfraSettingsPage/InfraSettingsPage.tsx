import { SettingsIcon } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import { PageHeader, Tabs, TabsContent, TabsList, TabsTrigger } from "@app/components/v3";
import { useProject } from "@app/context";
import { ProjectType } from "@app/hooks/api/projects/types";
import { ProjectGeneralTab } from "@app/pages/project/SettingsPage/components/ProjectGeneralTab";

import { ExecutionSection } from "./components/ExecutionSection";
import { StateStorageSection } from "./components/StateStorageSection";
import { VersionControlSection } from "./components/VersionControlSection";

export const InfraSettingsPage = () => {
  const { projectId } = useProject();

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col">
      <PageTitle title="Settings" />
      <PageHeader
        scope={ProjectType.InfraManager}
        icon={SettingsIcon}
        title="Settings"
        description="How this project runs, where its configuration comes from, and where its state is kept."
      />
      <Tabs defaultValue="execution">
        <TabsList>
          <TabsTrigger value="execution">Execution</TabsTrigger>
          <TabsTrigger value="version-control">Version Control</TabsTrigger>
          <TabsTrigger value="state-storage">State Storage</TabsTrigger>
          <TabsTrigger value="general">General</TabsTrigger>
        </TabsList>
        <TabsContent value="execution">
          <ExecutionSection key={projectId} />
        </TabsContent>
        <TabsContent value="version-control">
          <VersionControlSection key={projectId} />
        </TabsContent>
        <TabsContent value="state-storage">
          <StateStorageSection key={projectId} />
        </TabsContent>
        <TabsContent value="general">
          <ProjectGeneralTab />
        </TabsContent>
      </Tabs>
    </div>
  );
};
