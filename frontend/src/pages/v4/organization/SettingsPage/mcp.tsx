import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import { Switch } from "@infisical/cipher/ui/switch";

import type { Organization } from "@app/hooks/api/organization/types";

import { failed, saved } from "../../access/toast";
import { RESTRICTED } from "../../access/ui";
import { useV4Adapter } from "../../data/adapters";

export const McpCard = ({
  organization,
  canEdit
}: {
  organization: Organization;
  canEdit: boolean;
}) => {
  const updateOrg = useV4Adapter("org").useUpdateOrganization();
  const [confirmingOff, setConfirmingOff] = useState(false);
  const update = async (mcpEnabled: boolean) => {
    try {
      await updateOrg.mutateAsync({ orgId: organization.id, mcpEnabled });
      saved(`MCP access turned ${mcpEnabled ? "on" : "off"}`);
    } catch (error) {
      failed("Failed to update MCP access", error);
    }
  };
  return (
    <SettingsCard
      title="Infisical MCP"
      badges={
        <DocumentationLink
          href="https://infisical.com/docs/documentation/platform/mcp-server"
          subject="Infisical MCP"
        />
      }
      description="Control how members connect AI tools to this organization through the Infisical MCP server."
    >
      <Switch
        layout="row"
        label="Allow MCP clients"
        description="Members can connect AI tools such as Claude Code and use them within their own permissions."
        checked={organization.mcpEnabled}
        disabled={updateOrg.isPending}
        disabledReason={canEdit ? undefined : RESTRICTED}
        onCheckedChange={(checked) => (checked ? update(true) : setConfirmingOff(true))}
      />
      <AlertDialog open={confirmingOff} onOpenChange={setConfirmingOff}>
        <AlertDialogContent tone="danger">
          <AlertDialogHeader>
            <AlertDialogTitle>Turn off MCP access?</AlertDialogTitle>
            <AlertDialogDescription>
              Members&apos; MCP clients stop working right away, and nobody can connect a new one.
              Existing connections are kept and work again when you turn MCP access back on.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              loading={updateOrg.isPending}
              onClick={async (event) => {
                event.preventDefault();
                await update(false);
                setConfirmingOff(false);
              }}
            >
              Turn off
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsCard>
  );
};
