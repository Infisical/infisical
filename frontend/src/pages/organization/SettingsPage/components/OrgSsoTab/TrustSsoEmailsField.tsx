import { createNotification } from "@app/components/notifications";
import { OrgPermissionCan } from "@app/components/permissions";
import { Field, FieldContent, FieldDescription, FieldTitle, Toggle } from "@app/components/v3";
import { OrgPermissionSsoActions, OrgPermissionSubjects, useOrganization } from "@app/context";
import { isInfisicalCloud } from "@app/helpers/platform";
import { useUpdateOrgSsoSettings } from "@app/hooks/api";

export const TrustSsoEmailsField = () => {
  const { currentOrg } = useOrganization();
  const { mutateAsync } = useUpdateOrgSsoSettings();

  if (isInfisicalCloud()) return null;

  const handleToggle = async (value: boolean) => {
    if (!currentOrg?.id) return;

    await mutateAsync({ trustSsoEmails: value });

    createNotification({
      text: `Successfully ${value ? "enabled" : "disabled"} trust for identity provider emails`,
      type: "success"
    });
  };

  return (
    <Field orientation="horizontal">
      <FieldContent>
        <FieldTitle>Trust identity provider emails</FieldTitle>
        <FieldDescription>
          Skip email verification for members signing in through SAML or OIDC for the first time.
          Turn this on only if your identity provider verifies every email address it sends.
        </FieldDescription>
      </FieldContent>
      <OrgPermissionCan I={OrgPermissionSsoActions.Edit} a={OrgPermissionSubjects.Sso}>
        {(isAllowed) => (
          <Toggle
            id="trust-sso-emails"
            variant="org"
            checked={currentOrg?.trustSsoEmails ?? false}
            onCheckedChange={handleToggle}
            disabled={!isAllowed}
          />
        )}
      </OrgPermissionCan>
    </Field>
  );
};
