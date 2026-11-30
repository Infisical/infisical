import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Info, TriangleAlert } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Combobox,
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  Toggle,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  useOrganization,
  useOrgPermission
} from "@app/context";
import { PamApproverType } from "@app/hooks/api/pam";
import { SlackDirectMessageReadiness, TPamSlackApproverMatches } from "@app/hooks/api/pam/types";
import {
  fetchSlackReinstallUrl,
  useGetWorkflowIntegrations
} from "@app/hooks/api/workflowIntegrations/queries";
import {
  WorkflowIntegrationPlatform,
  WorkflowIntegrationStatus
} from "@app/hooks/api/workflowIntegrations/types";

export type TSlackApproverDraft = {
  enabled: boolean;
  workflowIntegrationId: string | null;
  allowDecisions: boolean;
};

type IntegrationOption = { value: string; label: string };

const renderWorkspace = (option: IntegrationOption) => (
  <span className="flex min-w-0 items-center gap-2">
    <img src="/images/integrations/Slack.svg" alt="" className="size-4 shrink-0" />
    <span className="truncate">{option.label}</span>
  </span>
);

type Props = {
  draft: TSlackApproverDraft;
  onChange: (draft: TSlackApproverDraft) => void;
  matches?: TPamSlackApproverMatches;
  isEmailOn: boolean;
  hasUnsavedChanges: boolean;
  savedIntegration?: IntegrationOption;
};

export const SlackApproverSettings = ({
  draft,
  onChange,
  matches,
  isEmailOn,
  hasUnsavedChanges,
  savedIntegration
}: Props) => {
  const { currentOrg } = useOrganization();
  const { permission } = useOrgPermission();
  const [isReconnecting, setIsReconnecting] = useState(false);
  const canReconnect = permission.can(OrgPermissionActions.Create, OrgPermissionSubjects.Settings);

  const { data: integrations = [] } = useGetWorkflowIntegrations(currentOrg.id);
  const options: IntegrationOption[] = integrations
    .filter(
      (integration) =>
        integration.integration === WorkflowIntegrationPlatform.SLACK &&
        integration.status === WorkflowIntegrationStatus.Installed
    )
    .map((integration) => ({ value: integration.id, label: integration.slug }));
  // A folder admin who can't read org settings can't list integrations, so the saved one comes from the folder.
  if (savedIntegration && !options.some((opt) => opt.value === savedIntegration.value)) {
    options.push(savedIntegration);
  }
  const selected = options.find((opt) => opt.value === draft.workflowIntegrationId) ?? null;

  const totals = (matches?.approvers ?? []).reduce(
    (acc, approver) => ({
      matched: acc.matched + approver.matched,
      total: acc.total + approver.total
    }),
    { matched: 0, total: 0 }
  );

  const reconnect = async () => {
    if (!selected) return;
    setIsReconnecting(true);
    try {
      window.location.href = await fetchSlackReinstallUrl({
        id: selected.value,
        returnTo: `${window.location.pathname}${window.location.search}`
      });
    } catch {
      setIsReconnecting(false);
      createNotification({ type: "error", text: `Couldn't start reconnecting ${selected.label}` });
    }
  };

  const integrationsLink = (
    <Link
      to="/organizations/$orgId/integrations"
      params={{ orgId: currentOrg.id }}
      search={{ selectedTab: "workflow-integrations" }}
      className="underline underline-offset-2"
    >
      Workflow Integrations
    </Link>
  );

  return (
    <>
      <Field orientation="horizontal">
        <FieldContent>
          <FieldLabel htmlFor="slack-approvers-on-request">Slack Approvers</FieldLabel>
          <FieldDescription id="slack-approvers-on-request-description">
            Approvers get a Slack DM for each new access request, in addition to the in-app
            notification.
          </FieldDescription>
        </FieldContent>
        <Toggle
          id="slack-approvers-on-request"
          variant="pam"
          aria-describedby="slack-approvers-on-request-description"
          checked={draft.enabled}
          onCheckedChange={(enabled) =>
            onChange({ ...draft, enabled, allowDecisions: enabled && draft.allowDecisions })
          }
        />
      </Field>

      {draft.enabled && (
        <>
          <Field>
            <FieldLabel htmlFor="slack-approvers-integration">Slack Integration</FieldLabel>
            <Combobox
              id="slack-approvers-integration"
              isClearable={false}
              value={selected}
              options={options}
              onValueChange={(next) => onChange({ ...draft, workflowIntegrationId: next.value })}
              getOptionValue={(opt) => opt.value}
              getOptionLabel={(opt) => opt.label}
              renderOption={renderWorkspace}
              renderValue={renderWorkspace}
              placeholder="Select a Slack integration..."
              emptyMessage="No Slack integrations. Connect one under Integrations > Workflow Integrations."
            />
            <FieldDescription>
              Approvers are matched to Slack users by their Infisical email.
            </FieldDescription>
          </Field>

          {selected && matches?.readiness === SlackDirectMessageReadiness.NeedsReconnect && (
            <Alert variant="warning">
              <TriangleAlert />
              <AlertTitle>Reconnect {selected.label} to send DMs</AlertTitle>
              <AlertDescription>
                {canReconnect ? (
                  <>
                    <span>Slack needs new permissions. Existing alerts keep working.</span>
                    <AlertAction>
                      <Tooltip open={hasUnsavedChanges ? undefined : false}>
                        <TooltipTrigger asChild>
                          <span>
                            <Button
                              variant="warning"
                              size="sm"
                              isPending={isReconnecting}
                              isDisabled={hasUnsavedChanges}
                              onClick={reconnect}
                            >
                              Reconnect
                            </Button>
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>Save your changes before reconnecting.</TooltipContent>
                      </Tooltip>
                    </AlertAction>
                  </>
                ) : (
                  <span>
                    Slack needs new permissions. Ask an organization admin to reconnect it under{" "}
                    {integrationsLink}.
                  </span>
                )}
              </AlertDescription>
            </Alert>
          )}

          {selected && matches?.readiness === SlackDirectMessageReadiness.InstanceNotConfigured && (
            <Alert variant="warning">
              <TriangleAlert />
              <AlertTitle>Slack DMs aren&apos;t set up on this instance</AlertTitle>
              <AlertDescription>
                An instance admin has to finish the Slack app setup under Server Console &gt;
                Integrations &gt; Slack.
              </AlertDescription>
            </Alert>
          )}

          {selected &&
            matches?.readiness === SlackDirectMessageReadiness.Ready &&
            totals.matched < totals.total && (
              <Alert variant="info">
                <Info />
                <AlertTitle>
                  {totals.matched} of {totals.total} people found in Slack
                </AlertTitle>
                <AlertDescription>
                  The rest get{" "}
                  {isEmailOn ? "email and in-app notifications" : "in-app notifications"}. See the
                  Slack column below.
                </AlertDescription>
              </Alert>
            )}

          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel htmlFor="slack-approvers-decide">Approve From Slack</FieldLabel>
              <FieldDescription id="slack-approvers-decide-description">
                Approvers can approve or deny with buttons in the DM. Turn off to require Infisical
                sign-in and MFA for every decision.
              </FieldDescription>
            </FieldContent>
            <Toggle
              id="slack-approvers-decide"
              variant="pam"
              aria-describedby="slack-approvers-decide-description"
              checked={draft.allowDecisions}
              onCheckedChange={(allowDecisions) => onChange({ ...draft, allowDecisions })}
            />
          </Field>
        </>
      )}
    </>
  );
};

export const SlackMatchCell = ({
  match,
  email
}: {
  match?: TPamSlackApproverMatches["approvers"][number];
  email?: string;
}) => {
  if (!match || (match.type === PamApproverType.User && !match.checked)) {
    return <span className="text-sm text-muted">-</span>;
  }

  if (match.type === PamApproverType.Group) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span>
            <Badge variant={match.matched === match.total ? "neutral" : "warning"}>
              {match.matched} of {match.total} on Slack
            </Badge>
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">
          {match.checked
            ? "Members are DM'd individually. Members without a Slack account for their email get the folder's other notifications."
            : "Only the first members were checked. Members are DM'd individually."}
        </TooltipContent>
      </Tooltip>
    );
  }

  if (match.matched > 0) {
    return (
      <span className="flex items-center gap-1.5 text-sm">
        <img src="/images/integrations/Slack.svg" alt="" className="size-3.5" />
        {match.slackHandle ? `@${match.slackHandle}` : "Found"}
      </span>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span>
          <Badge variant="warning">Not Found in Slack</Badge>
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">
        No Slack user has the email {email ?? "on this account"}. This approver still gets the
        folder&apos;s other notifications.
      </TooltipContent>
    </Tooltip>
  );
};
