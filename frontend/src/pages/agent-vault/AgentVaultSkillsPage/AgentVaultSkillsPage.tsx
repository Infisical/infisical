import { BookOpenTextIcon } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import { AccessRestrictedDialog, PageHeader } from "@app/components/v3";
import {
  ProjectPermissionAgentVaultSkillActions,
  ProjectPermissionSub,
  useProjectPermission
} from "@app/context";
import { canManageAgentVaultSkills } from "@app/helpers/agentVaultPermissions";
import { ProjectType } from "@app/hooks/api/projects/types";

import { SkillsCard } from "./components/SkillsCard";

export const AgentVaultSkillsPage = () => {
  const { permission } = useProjectPermission();
  const canManage = canManageAgentVaultSkills(permission);
  const canRead = permission.can(
    ProjectPermissionAgentVaultSkillActions.Read,
    ProjectPermissionSub.AgentVaultSkills
  );

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col">
      <PageTitle title="Skills" />

      <PageHeader
        scope={ProjectType.AgentVault}
        icon={BookOpenTextIcon}
        title="Skills"
        description={
          canManage
            ? "Keep the instructions agents follow and deliver them through access bundles."
            : "The instructions your agents get, granted to you directly or through access bundles."
        }
      />
      {canManage || canRead ? (
        <SkillsCard />
      ) : (
        <AccessRestrictedDialog
          missing={[
            {
              action: ProjectPermissionAgentVaultSkillActions.Read,
              subject: ProjectPermissionSub.AgentVaultSkills,
              scope: "project"
            }
          ]}
        />
      )}
    </div>
  );
};
