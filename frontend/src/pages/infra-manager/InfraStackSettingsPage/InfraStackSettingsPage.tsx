import { SettingsIcon } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import { PageHeader } from "@app/components/v3";
import { useInfraProject } from "@app/hooks/api/infraManager";
import { ProjectType } from "@app/hooks/api/projects/types";

import { InfraLoadError } from "../components/InfraLoadError";
import { StackNav } from "../components/StackNav";
import { useInfraStackRef } from "../components/useInfraScope";
import { ExecutionSection } from "../InfraSettingsPage/components/ExecutionSection";
import { RunBehaviorSection } from "../InfraSettingsPage/components/RunBehaviorSection";
import { DeleteStackSection } from "./components/DeleteStackSection";
import { StackDetailsSection } from "./components/StackDetailsSection";
import { StackSourceSection } from "./components/StackSourceSection";

export const InfraStackSettingsPage = () => {
  const { projectId, stackId } = useInfraStackRef();
  const { isPending, settingsLoadError: loadError } = useInfraProject(projectId, stackId);
  // The forms read their initial values once, so they mount only after the settings have loaded.
  const formKey = `${stackId}-${isPending}`;

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col gap-5">
      <PageTitle title="Stack Settings" />
      <StackNav />
      <PageHeader
        scope={ProjectType.InfraManager}
        icon={SettingsIcon}
        title="Stack Settings"
        description="This stack's folder, branch, engine and run behavior. The gateway and repository are set on the project."
      />
      {/* A form built from settings that failed to load would save defaults over the real ones. */}
      {loadError ? (
        <InfraLoadError message={loadError} />
      ) : (
        <div className="flex flex-col gap-6">
          <StackDetailsSection key={`details-${formKey}`} />
          <StackSourceSection key={`source-${formKey}`} />
          <ExecutionSection key={`engine-${formKey}`} />
          <RunBehaviorSection key={`run-${formKey}`} />
          <DeleteStackSection />
        </div>
      )}
    </div>
  );
};
