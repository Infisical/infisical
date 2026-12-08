import { RefreshCwIcon, ShieldCheck } from "lucide-react";

import { GatewayPoolsUpgradeIntent, UpgradeGate } from "@app/components/license/UpgradeGate";
import { createNotification } from "@app/components/notifications";
import { OrgPermissionCan } from "@app/components/permissions";
import {
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldTitle,
  Toggle
} from "@app/components/v3";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  useOrganization,
  useSubscription
} from "@app/context";
import { usePopUp, useScopeVariant } from "@app/hooks";
import { useUpdateOrg } from "@app/hooks/api/organization/queries";

export const GatewayPoliciesSection = () => {
  const scopeVariant = useScopeVariant();
  const { currentOrg, isSubOrganization } = useOrganization();
  const { subscription } = useSubscription();
  const { mutateAsync: updateOrg, isPending } = useUpdateOrg();
  const { popUp, handlePopUpOpen, handlePopUpToggle } = usePopUp(["upgradePlan"] as const);

  const isPoolRequired = Boolean(currentOrg?.requireGatewayPools);
  const isAutoUpdateEnabled = currentOrg?.gatewayAutoUpdateEnabled ?? true;

  const handleAutoUpdateToggle = async (state: boolean) => {
    if (!currentOrg?.id) return;

    await updateOrg({ orgId: currentOrg.id, gatewayAutoUpdateEnabled: state });

    createNotification({
      text: state
        ? "Gateways in this organization now update automatically"
        : "Gateways in this organization now stay on the version they run",
      type: "success"
    });
  };

  const handleToggle = async (state: boolean) => {
    if (!currentOrg?.id) return;

    if (state && !subscription?.gatewayPool) {
      handlePopUpOpen("upgradePlan");
      return;
    }

    await updateOrg({ orgId: currentOrg.id, requireGatewayPools: state });

    createNotification({
      text: state
        ? "Resources in this organization now require a gateway pool"
        : "Resources in this organization can now use individual gateways",
      type: "success"
    });
  };

  return (
    <>
      <Card>
        <CardHeader className="border-b">
          <CardTitle>
            <ShieldCheck className="size-4 text-accent" />
            Enforcement
            {isPoolRequired && <Badge variant="success">Active</Badge>}
          </CardTitle>
          <CardDescription>
            Control how resources in your organization use gateways.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldTitle>Require Gateway Pools</FieldTitle>
                <FieldDescription>
                  Only allow resources to connect through a gateway pool, not an individual gateway.
                  Resources already using an individual gateway keep working.
                </FieldDescription>
              </FieldContent>
              <OrgPermissionCan I={OrgPermissionActions.Edit} a={OrgPermissionSubjects.Settings}>
                {(isAllowed) => (
                  <Toggle
                    id="require-gateway-pools"
                    variant={scopeVariant}
                    checked={isPoolRequired}
                    onCheckedChange={handleToggle}
                    disabled={!isAllowed || isPending}
                  />
                )}
              </OrgPermissionCan>
            </Field>
          </FieldGroup>
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="border-b">
          <CardTitle>
            <RefreshCwIcon className="size-4 text-accent" />
            Updates
          </CardTitle>
          <CardDescription>
            Control how gateways in your organization keep their Infisical CLI up to date.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldTitle>Automatic Gateway Updates</FieldTitle>
                <FieldDescription>
                  Let gateways update their Infisical CLI to new releases on their own.{" "}
                  {isSubOrganization
                    ? "Set in the root organization, which covers the gateways in its sub-organizations."
                    : "Turn off to keep every gateway on the version it runs."}
                </FieldDescription>
              </FieldContent>
              <OrgPermissionCan I={OrgPermissionActions.Edit} a={OrgPermissionSubjects.Settings}>
                {(isAllowed) => (
                  <Toggle
                    id="gateway-auto-update"
                    aria-label="Automatic gateway updates"
                    variant={scopeVariant}
                    checked={isAutoUpdateEnabled}
                    onCheckedChange={handleAutoUpdateToggle}
                    disabled={!isAllowed || isPending || isSubOrganization}
                  />
                )}
              </OrgPermissionCan>
            </Field>
          </FieldGroup>
        </CardContent>
      </Card>
      <UpgradeGate
        paywallKey="organization.gateway.require-pools"
        isOpen={popUp.upgradePlan.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("upgradePlan", isOpen)}
        intent={GatewayPoolsUpgradeIntent}
      />
    </>
  );
};
