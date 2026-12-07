import { useState } from "react";
import { KeyRound, TriangleAlertIcon } from "lucide-react";

import {
  CrossProjectSecretSharingUpgradeIntent,
  useUpgradeGate
} from "@app/components/license/UpgradeGate";
import { createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import { OrgPermissionCan } from "@app/components/permissions";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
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
import { PageHeader } from "@app/components/v3/platform";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  useOrganization,
  useSubscription
} from "@app/context";
import { useUpdateOrg } from "@app/hooks/api/organization/queries";
import { ProjectType } from "@app/hooks/api/projects/types";

import { HoneyTokenSection } from "./honey-token-config/HoneyTokenSection";
import { ProjectTemplatesSection } from "./project-templates/ProjectTemplatesSection";

export const ProductSettingsPage = () => {
  const { currentOrg } = useOrganization();
  const { mutateAsync: updateOrg, isPending } = useUpdateOrg();
  const { subscription } = useSubscription();
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  const [isDisableSharingConfirmOpen, setIsDisableSharingConfirmOpen] = useState(false);

  const handleToggle = async (state: boolean) => {
    if (!currentOrg?.id) return;

    await updateOrg({
      orgId: currentOrg.id,
      blockDuplicateSecretSyncDestinations: state
    });

    createNotification({
      text: `Successfully ${state ? "enabled" : "disabled"} blocking duplicate secret sync destinations for this organization`,
      type: "success"
    });
  };

  const handleCrossProjectSharingToggle = async (state: boolean) => {
    if (!currentOrg?.id) return;

    if (state && !subscription?.crossProjectSecretSharing) {
      openUpgradeGate({
        intent: CrossProjectSecretSharingUpgradeIntent,
        paywallKey: "organization.product-settings"
      });
      return;
    }

    await updateOrg({
      orgId: currentOrg.id,
      allowCrossProjectSecretSharing: state
    });

    createNotification({
      text: `Successfully ${state ? "enabled" : "disabled"} cross-project secret sharing for this organization`,
      type: "success"
    });
  };

  return (
    <>
      <PageTitle title="Product Settings" />
      <link rel="icon" href="/infisical.ico" />
      <div>
        <div className="mx-auto w-full max-w-8xl bg-page text-foreground-inverse">
          <PageHeader
            scope={ProjectType.SecretManager}
            title="Product Settings"
            description="Configure organization-wide settings for secrets management projects."
          />
          <div className="flex flex-col gap-4 pb-8">
            <Card>
              <CardHeader>
                <CardTitle>
                  <KeyRound className="size-4 text-accent" />
                  Policies
                </CardTitle>
                <CardDescription>
                  Configure organization-wide policies for secrets management.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <FieldGroup>
                  <Field orientation="horizontal">
                    <FieldContent>
                      <FieldTitle id="block-duplicate-secret-sync-destinations-title">
                        Unique Secret Sync Destination Policy
                      </FieldTitle>
                      <FieldDescription>
                        When enabled, ensures each destination can only be used by one secret sync
                        configuration, preventing potential conflicts or overwrites.
                      </FieldDescription>
                    </FieldContent>
                    <OrgPermissionCan
                      I={OrgPermissionActions.Edit}
                      a={OrgPermissionSubjects.Settings}
                    >
                      {(isAllowed) => (
                        <Toggle
                          id="block-duplicate-secret-sync-destinations"
                          aria-labelledby="block-duplicate-secret-sync-destinations-title"
                          variant="project"
                          checked={currentOrg?.blockDuplicateSecretSyncDestinations ?? false}
                          onCheckedChange={(value) => handleToggle(value)}
                          disabled={!isAllowed || isPending}
                        />
                      )}
                    </OrgPermissionCan>
                  </Field>
                  <Field orientation="horizontal">
                    <FieldContent>
                      <FieldTitle id="allow-cross-project-secret-sharing-title">
                        Cross-project secret sharing
                      </FieldTitle>
                      <FieldDescription>
                        When enabled, allows secret imports and secret references to target folders
                        and secrets from other projects within the same organization.
                      </FieldDescription>
                    </FieldContent>
                    <OrgPermissionCan
                      I={OrgPermissionActions.Edit}
                      a={OrgPermissionSubjects.Settings}
                    >
                      {(isAllowed) => (
                        <Toggle
                          id="allow-cross-project-secret-sharing"
                          aria-labelledby="allow-cross-project-secret-sharing-title"
                          variant="project"
                          checked={currentOrg?.allowCrossProjectSecretSharing ?? false}
                          onCheckedChange={(value) => {
                            if (!value) {
                              setIsDisableSharingConfirmOpen(true);
                              return;
                            }
                            handleCrossProjectSharingToggle(value);
                          }}
                          disabled={!isAllowed || isPending}
                        />
                      )}
                    </OrgPermissionCan>
                  </Field>
                </FieldGroup>
              </CardContent>
            </Card>
            <HoneyTokenSection />
            <OrgPermissionCan
              I={OrgPermissionActions.Read}
              a={OrgPermissionSubjects.ProjectTemplates}
            >
              {(isAllowed) => isAllowed && <ProjectTemplatesSection />}
            </OrgPermissionCan>
          </div>
        </div>
      </div>
      <AlertDialog open={isDisableSharingConfirmOpen} onOpenChange={setIsDisableSharingConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disable Cross-Project Secret Sharing?</AlertDialogTitle>
            <AlertDialogDescription>
              Projects in this organization will no longer be able to share secrets with each other.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Alert variant="warning">
            <TriangleAlertIcon />
            <AlertDescription>
              Existing secret imports and secret references that point to other projects will stop
              resolving, which can break secret syncs and other integrations that depend on them.
            </AlertDescription>
          </Alert>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="danger"
              onClick={() => handleCrossProjectSharingToggle(false)}
            >
              Disable
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {upgradeGate}
    </>
  );
};
