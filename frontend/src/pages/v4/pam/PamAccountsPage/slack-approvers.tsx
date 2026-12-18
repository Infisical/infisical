import { useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Field } from "@infisical/cipher/ui/field";
import { Stack } from "@infisical/cipher/ui/layout";
import { Link } from "@infisical/cipher/ui/link";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import { Switch } from "@infisical/cipher/ui/switch";

import {
  OrgPermissionActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import { toV3Href } from "@app/helpers/v4Bridge";
import {
  PamApproverType,
  SlackDirectMessageReadiness,
  type TPamSlackApproverMatches
} from "@app/hooks/api/pam";
import {
  WorkflowIntegrationPlatform,
  WorkflowIntegrationStatus
} from "@app/hooks/api/workflowIntegrations/types";

import { useOrgId, useOrgPermission } from "../../access/permissions";
import { failed } from "../../access/toast";
import { ProviderIcon } from "../../components/provider-icon";
import { useV4Adapter } from "../../data/adapters";
import { orgHref, useGo } from "../../links";
import { PLATFORM_ICONS } from "../../organization/IntegrationsPage/workflow-platforms";

export type TSlackApproversDraft = {
  enabled: boolean;
  workflowIntegrationId: string | null;
  allowDecisions: boolean;
};

const MAX_NAMED_UNMATCHED = 2;

const slackMedia = (
  <ProviderIcon icon={PLATFORM_ICONS[WorkflowIntegrationPlatform.SLACK]} alt="" size="sm" />
);

const joinNames = (names: string[]) =>
  names.length > MAX_NAMED_UNMATCHED
    ? `${names.slice(0, MAX_NAMED_UNMATCHED).join(", ")} and ${names.length - MAX_NAMED_UNMATCHED} others`
    : names.join(" and ");

export const SlackApproversCard = ({
  draft,
  matches,
  approverName,
  isEmailOn,
  dirty,
  disabled,
  error,
  savedIntegration,
  onChange
}: {
  draft: TSlackApproversDraft;
  matches?: TPamSlackApproverMatches;
  approverName: (approver: { type: PamApproverType; id: string }) => string;
  isEmailOn: boolean;
  dirty: boolean;
  disabled: boolean;
  error?: string;
  savedIntegration?: { id: string; slug: string };
  onChange: (draft: TSlackApproversDraft) => void;
}) => {
  const orgId = useOrgId();
  const go = useGo();
  const { permission } = useOrgPermission();
  const canListIntegrations = permission.can(
    OrgPermissionActions.Read,
    OrgPermissionSubjects.Settings
  );
  const canReconnect = permission.can(OrgPermissionActions.Create, OrgPermissionSubjects.Settings);
  const pamAccess = useV4Adapter("pamAccess");
  const integrationsQuery = useV4Adapter("projectIntegrations").useWorkflowIntegrations(
    canListIntegrations ? orgId : undefined
  );
  const [reconnecting, setReconnecting] = useState(false);
  const [showAllUnmatched, setShowAllUnmatched] = useState(false);

  const options = (integrationsQuery.data ?? [])
    .filter(
      ({ integration, status }) =>
        integration === WorkflowIntegrationPlatform.SLACK &&
        status === WorkflowIntegrationStatus.Installed
    )
    .map(({ id, slug }) => ({ value: id, label: slug, media: slackMedia }));
  if (savedIntegration && !options.some(({ value }) => value === savedIntegration.id)) {
    options.push({ value: savedIntegration.id, label: savedIntegration.slug, media: slackMedia });
  }
  const selected = options.find(({ value }) => value === draft.workflowIntegrationId);
  const readiness = selected ? matches?.readiness : undefined;

  const checkedMatches = matches?.approvers ?? [];
  const isCheckPartial = checkedMatches.some(({ checked }) => !checked);
  const unmatched = checkedMatches
    .filter(({ checked, matched, total }) => checked && matched < total)
    .map((match) =>
      match.type === PamApproverType.User
        ? approverName(match)
        : `${approverName(match)} (${match.total - match.matched} of ${match.total} members)`
    );

  const reconnect = async () => {
    if (!selected) return;
    setReconnecting(true);
    try {
      const url = await pamAccess.fetchSlackReinstallUrl({
        id: selected.value,
        returnTo: toV3Href(`${window.location.pathname}${window.location.search}`)
      });
      if (url) window.location.href = url;
      else setReconnecting(false);
    } catch (reason) {
      setReconnecting(false);
      failed(`Couldn't start reconnecting ${selected.label}`, reason);
    }
  };

  return (
    <SettingsCard title="Approver Slack messages">
      <Stack gap={16}>
        <Switch
          layout="row"
          label="Message approvers in Slack on new requests"
          description="Approvers are matched to Slack users by their Infisical email."
          checked={draft.enabled}
          disabledReason={disabled ? "Wait for the save to finish" : undefined}
          onCheckedChange={(enabled) =>
            onChange({ ...draft, enabled, allowDecisions: enabled && draft.allowDecisions })
          }
        />
        {draft.enabled && (
          <>
            <Field label="Slack integration" error={error}>
              <Combobox
                label="Slack integration"
                placeholder="Select a Slack integration"
                options={options}
                value={draft.workflowIntegrationId ?? ""}
                loading={canListIntegrations && integrationsQuery.isPending}
                invalid={Boolean(error)}
                disabledReason={disabled ? "Wait for the save to finish" : undefined}
                emptyText="No Slack integrations. Connect one under Workflow integrations."
                onChange={(workflowIntegrationId) => onChange({ ...draft, workflowIntegrationId })}
              />
            </Field>
            {selected && readiness === SlackDirectMessageReadiness.NeedsReconnect && (
              <Alert
                tone="warn"
                title={`Reconnect ${selected.label} to send messages`}
                actions={
                  canReconnect ? (
                    <Button
                      variant="outline"
                      size="sm"
                      loading={reconnecting}
                      disabledReason={dirty ? "Save your changes before reconnecting" : undefined}
                      onClick={reconnect}
                    >
                      Reconnect
                    </Button>
                  ) : undefined
                }
              >
                {canReconnect ? (
                  "Slack needs new permissions. Existing alerts keep working."
                ) : (
                  <>
                    Slack needs new permissions. Ask an organization admin to reconnect it under{" "}
                    <Link
                      underline="always"
                      link={go.link(
                        orgHref(orgId, "/integrations?selectedTab=workflow-integrations")
                      )}
                    >
                      Workflow integrations
                    </Link>
                    .
                  </>
                )}
              </Alert>
            )}
            {selected && readiness === SlackDirectMessageReadiness.InstanceNotConfigured && (
              <Alert tone="warn" title="Slack messages aren't set up on this instance">
                An instance admin has to finish the Slack app setup under Server Console &gt;
                Integrations &gt; Slack.
              </Alert>
            )}
            {selected &&
              readiness === SlackDirectMessageReadiness.Ready &&
              (unmatched.length > 0 || isCheckPartial) && (
                <Alert
                  tone="info"
                  title={
                    unmatched.length > 0
                      ? `${joinNames(unmatched)} ${unmatched.length === 1 ? "isn't" : "aren't"} in Slack`
                      : "Some approvers weren't checked against Slack"
                  }
                  actions={
                    unmatched.length > MAX_NAMED_UNMATCHED ? (
                      <Button
                        variant="link"
                        size="xs"
                        onClick={() => setShowAllUnmatched((showing) => !showing)}
                      >
                        {showAllUnmatched ? "Show less" : `Show all ${unmatched.length}`}
                      </Button>
                    ) : undefined
                  }
                >
                  {[
                    unmatched.length > 0 &&
                      `No Slack account has their Infisical email, so they get ${
                        isEmailOn ? "email and in-app notifications" : "in-app notifications"
                      } only.`,
                    isCheckPartial &&
                      "Large groups were only partly checked. Members without a Slack account still get the other notifications."
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  {showAllUnmatched && unmatched.length > MAX_NAMED_UNMATCHED && (
                    <ul>
                      {unmatched.map((name) => (
                        <li key={name}>{name}</li>
                      ))}
                    </ul>
                  )}
                </Alert>
              )}
            <Switch
              layout="row"
              label="Approve from Slack"
              description="Approvers can approve or deny from the message."
              checked={draft.allowDecisions}
              disabledReason={disabled ? "Wait for the save to finish" : undefined}
              onCheckedChange={(allowDecisions) => onChange({ ...draft, allowDecisions })}
            />
          </>
        )}
      </Stack>
    </SettingsCard>
  );
};
