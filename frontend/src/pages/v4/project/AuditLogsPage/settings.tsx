import { useState } from "react";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";

import {
  AuditLogsUpgradeIntent,
  AuditRetentionUpgradeIntent
} from "@app/components/license/UpgradeGate/capability-upgrade-intents";
import {
  ProjectPermissionAuditLogsActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { isInfisicalCloud } from "@app/helpers/platform";

import { useProjectPermission } from "../../access/permissions";
import { useProjectScope } from "../../access/project/scope";
import { failed, saved as savedToast } from "../../access/toast";
import { AccessRestricted, projectPermission } from "../../access/ui";
import { useV4Adapter } from "../../data/adapters";
import type { TAuditLogPlan } from "../../data/audit-logs/contract";
import { useV4Session } from "../../data/session/contract";
import { useUpgradeGate } from "../../license";
import { EventClassesCard } from "../../organization/AuditLogsPage/event-classes";
import { PageLoader } from "../../shell/project-gate";
import { type Scope, scopeOf } from "./scope";

const MAX_RETENTION_DAYS = 36_500;
const EDIT_REQUIRED = "You need the Edit permission on Audit Logs to change these settings.";

const isInvalidDays = (days: number) =>
  !Number.isInteger(days) || days < 0 || days > MAX_RETENTION_DAYS;

const needsRetentionUpgrade = (plan: TAuditLogPlan | undefined, days: number) =>
  plan?.auditLogs === false ||
  (plan?.auditLogsRetentionDays != null && days > plan.auditLogsRetentionDays);

const ProjectEventClassesCard = ({
  projectId,
  projectType,
  canEdit
}: Scope & { canEdit: boolean }) => {
  const { organization } = useV4Session();
  const adapter = useV4Adapter("auditLogs");
  const { data: plan } = adapter.usePlan(organization.id);
  const { data: settings, isPending, error } = adapter.useProjectSettings(projectId);
  const update = adapter.useUpdateProjectSettings();
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();

  return (
    <>
      <EventClassesCard
        description={`Choose which classes of events ${scopeOf(projectType)} records.`}
        settings={settings}
        isPending={isPending}
        error={error}
        locked={canEdit ? undefined : EDIT_REQUIRED}
        upgradeBlocked={() => {
          if (!plan || plan.auditLogs) return false;
          openUpgradeGate({
            intent: {
              ...AuditLogsUpgradeIntent,
              description: "Choose which audit events are recorded."
            },
            paywallKey: "project.audit-log-settings"
          });
          return true;
        }}
        onSave={(eventClasses) => update.mutateAsync({ projectId, eventClasses })}
      />
      {upgradeGate}
    </>
  );
};

const RetentionCard = ({ projectId, projectType, canEdit }: Scope & { canEdit: boolean }) => {
  const { organization } = useV4Session();
  const adapter = useV4Adapter("auditLogs");
  const { data: plan } = adapter.usePlan(organization.id);
  const { data: project, isPending } = useV4Adapter("access").useProject(projectId);
  const update = adapter.useUpdateProjectRetention();
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  const unlimited = plan?.auditLogsRetentionDays === null;
  const initial =
    project?.auditLogsRetentionDays ?? (unlimited ? 0 : (plan?.auditLogsRetentionDays ?? 0));
  const [saved, setSaved] = useState<number>();
  const stored = saved ?? initial;
  const [draft, setDraft] = useState<string>();
  const text = draft ?? (unlimited && !stored ? "" : String(stored));
  const days = text === "" ? 0 : Number(text);
  const invalid = isInvalidDays(days);

  const locked = canEdit ? undefined : EDIT_REQUIRED;

  return (
    <>
      <SettingsCard
        title="Retention"
        description={`Set how many days to keep audit logs for ${scopeOf(projectType)}.`}
        loading={isPending}
        dirty={draft !== undefined && days !== stored}
        locked={locked}
        onDiscard={() => setDraft(undefined)}
        onSave={async () => {
          if (invalid) return;
          if (needsRetentionUpgrade(plan, days)) {
            openUpgradeGate({
              intent: AuditRetentionUpgradeIntent,
              paywallKey: "project.audit-logs-retention"
            });
            return;
          }
          try {
            await update.mutateAsync({
              projectId,
              auditLogsRetentionDays: days
            });
          } catch (error) {
            failed("Failed to update audit log retention", error);
            return;
          }
          setSaved(days);
          setDraft(undefined);
          savedToast("Audit log retention updated");
        }}
      >
        <Field
          label="Number of days"
          description={
            unlimited ? "Leave empty to use your plan's retention, which has no limit." : undefined
          }
          error={invalid ? `Enter a whole number of days up to ${MAX_RETENTION_DAYS}.` : undefined}
        >
          <Input
            type="number"
            min={1}
            step={1}
            inputMode="numeric"
            value={text}
            placeholder={unlimited ? "Unlimited" : undefined}
            invalid={invalid}
            disabled={Boolean(locked)}
            onChange={(event) => setDraft(event.target.value)}
          />
        </Field>
      </SettingsCard>
      {upgradeGate}
    </>
  );
};

export const AuditLogSettings = (scope: Scope) => {
  const { permission, isPending } = useProjectPermission(scope.projectId);
  if (isPending) return <PageLoader label="Loading audit log settings" />;
  if (!permission.can(ProjectPermissionAuditLogsActions.Read, ProjectPermissionSub.AuditLogs))
    return (
      <AccessRestricted
        missing={[
          projectPermission(ProjectPermissionAuditLogsActions.Read, ProjectPermissionSub.AuditLogs)
        ]}
      />
    );
  const canEdit = permission.can(
    ProjectPermissionAuditLogsActions.Edit,
    ProjectPermissionSub.AuditLogs
  );
  return (
    <Stack gap={24}>
      <ProjectEventClassesCard {...scope} canEdit={canEdit} />
      {!isInfisicalCloud() && <RetentionCard {...scope} canEdit={canEdit} />}
    </Stack>
  );
};

export const ProjectAuditLogSettings = () => {
  const { projectId, projectType } = useProjectScope();
  return <AuditLogSettings key={projectId} projectId={projectId} projectType={projectType} />;
};
