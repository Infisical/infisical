import { useMemo, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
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
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Stack } from "@infisical/cipher/ui/layout";
import { NameLine } from "@infisical/cipher/ui/name-line";
import { SettingsCard, useAutosave } from "@infisical/cipher/ui/settings-card";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Switch } from "@infisical/cipher/ui/switch";
import { UnplugIcon } from "lucide-react";

import {
  ProjectPermissionActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import type {
  TAgentVaultAllowedApps,
  TUpdateAgentVaultAllowedAppsDTO
} from "@app/hooks/api/agentVault/types";

import { useProjectPermission } from "../../../access/permissions";
import { saved } from "../../../access/toast";
import { RESTRICTED } from "../../../access/ui";
import { useV4Adapter } from "../../../data/adapters";
import { useV4Session } from "../../../data/session/contract";
import { McpAppMedia } from "../../resources/mcp-app";
import { connectionsLink, connectionsText, CountLink, useConnectionCounts } from "../../resources/cross-links";

const OTHER_APPS = { name: "Other apps", host: null, key: null };

type TSwitches = { apps: Record<string, boolean>; allowOtherApps: boolean };
// A switch being turned off, which waits for the admin to confirm. A null key is Other apps.
type TTurningOff = { key: string | null; name: string };

const switchesOf = ({ apps, allowOtherApps }: TAgentVaultAllowedApps): TSwitches => ({
  apps: Object.fromEntries(apps.map(({ key, allowed }) => [key, allowed])),
  allowOtherApps
});

// Only the switches that changed, so a save never writes an app the admin didn't touch: an app recognized after the
// policy was first saved keeps following Other apps.
const changesOf = (from: TSwitches, to: TSwitches): TUpdateAgentVaultAllowedAppsDTO => {
  const apps = Object.fromEntries(
    Object.entries(to.apps).filter(([key, allowed]) => from.apps[key] !== allowed)
  );
  return {
    ...(Object.keys(apps).length ? { apps } : {}),
    ...(to.allowOtherApps === from.allowOtherApps ? {} : { allowOtherApps: to.allowOtherApps })
  };
};

export const AllowedAppsSheet = ({
  orgId,
  projectId,
  projectName,
  open,
  onOpenChange,
  inline
}: {
  orgId: string;
  projectId: string;
  projectName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  inline?: boolean;
}) => {
  const settings = useV4Adapter("agentVaultSettings");
  const { organization } = useV4Session();
  const { permission } = useProjectPermission(projectId);
  const canEdit =
    permission.can(ProjectPermissionActions.Edit, ProjectPermissionSub.Settings) &&
    permission.can(
      ProjectPermissionAgentVaultSessionActions.RevokeAny,
      ProjectPermissionSub.AgentVaultSessions
    );
  const { data, isPending, error } = settings.useAllowedApps(orgId, projectId);
  const update = settings.useUpdateAllowedApps(orgId, projectId);
  // Who an app switch affects, so an admin sees it before turning the app off.
  const counts = useConnectionCounts(orgId, projectId);
  const [turningOff, setTurningOff] = useState<TTurningOff>();

  // The demo builds a new object on every read, so the stored value is keyed by its contents to keep it stable.
  const signature = data ? JSON.stringify(switchesOf(data)) : "";
  const stored = useMemo<TSwitches>(
    () => (signature ? JSON.parse(signature) : { apps: {}, allowOtherApps: true }),
    [signature]
  );
  const { value, save, pending } = useAutosave({
    value: stored,
    errorMessage: "Couldn't update the allowed MCP apps. Try again.",
    onSave: async (next) => {
      const changes = changesOf(stored, next);
      if (!changes.apps && changes.allowOtherApps === undefined) return;
      await update.mutateAsync(changes);
      const appKey = Object.keys(changes.apps ?? {})[0];
      const name = appKey ? data?.apps.find((app) => app.key === appKey)?.name : OTHER_APPS.name;
      const allowed = appKey ? changes.apps?.[appKey] : changes.allowOtherApps;
      if (name) saved(`${name} turned ${allowed ? "on" : "off"}`);
    }
  });

  const set = (key: string | null, allowed: boolean) =>
    save(
      key === null
        ? { ...value, allowOtherApps: allowed }
        : { ...value, apps: { ...value.apps, [key]: allowed } }
    );
  const onChange = (key: string | null, name: string) => (checked: boolean) => {
    if (checked) set(key, true);
    else setTurningOff({ key, name });
  };

  const locked = organization.isSubOrganization
    ? "Apps can't connect to projects in a sub-organization."
    : undefined;
  const disabledReason = locked ?? (canEdit ? undefined : RESTRICTED);
  const isLoadFailed = Boolean(error) && !data;
  const isOtherApps = turningOff?.key === null;

  const list = (
    <>
          {isLoadFailed && (
            <EmptyState
              ghost={false}
              size="sm"
              media="bare"
              icon="alert"
              title="Couldn't load the allowed MCP apps"
              description="Refresh the page to try again."
            />
          )}
          {isPending && <Skeleton lines={2} height={32} />}
          {data && (
            <Stack gap={0}>
              {locked && <Alert tone="neutral">{locked}</Alert>}
              {data.apps.map((app) => (
                <Switch
                  key={app.key}
                  layout="row"
                  label={
                    <NameLine media={<McpAppMedia app={{ ...app, host: null }} size="md" />}>
                      {app.name}
                    </NameLine>
                  }
                  description={
                    inline ? (
                      <CountLink
                        link={connectionsLink(orgId, projectId, { through: "app", q: app.name })}
                      >
                        {connectionsText(counts.byApp(app.name))}
                      </CountLink>
                    ) : undefined
                  }
                  checked={value.apps[app.key] ?? app.allowed}
                  disabled={pending}
                  disabledReason={disabledReason}
                  onCheckedChange={onChange(app.key, app.name)}
                />
              ))}
              <Switch
                layout="row"
                label={
                  <NameLine media={<McpAppMedia app={OTHER_APPS} size="md" />}>
                    {OTHER_APPS.name}
                  </NameLine>
                }
                checked={value.allowOtherApps}
                disabled={pending}
                disabledReason={disabledReason}
                onCheckedChange={onChange(null, OTHER_APPS.name)}
              />
            </Stack>
          )}
    </>
  );
  const confirmTurnOff = (
        <AlertDialog
          open={Boolean(turningOff)}
          onOpenChange={(isOpen) => !isOpen && setTurningOff(undefined)}
        >
          <AlertDialogContent tone="danger" icon={UnplugIcon} pending={pending}>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {isOtherApps ? "Turn off other apps?" : `Turn off ${turningOff?.name ?? ""}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {isOtherApps
                  ? `Members can't connect unlisted apps to ${projectName} anymore, and their existing connections stop at the MCP gateway's next poll.`
                  : `Members can't connect ${turningOff?.name ?? ""} to ${projectName} anymore, and existing ${turningOff?.name ?? ""} connections stop at the MCP gateway's next poll.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                loading={pending}
                onClick={async (event) => {
                  event.preventDefault();
                  if (!turningOff) return;
                  await set(turningOff.key, false);
                  setTurningOff(undefined);
                }}
              >
                Turn off
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
  );
  if (inline)
    return (
      <>
        <SettingsCard
          title="Apps members can connect"
          description="Turning an app off also stops its existing connections at the MCP gateway's next poll."
          loading={isPending}
          locked={locked}
        >
          {list}
        </SettingsCard>
        {confirmTurnOff}
      </>
    );
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent size="md" pending={pending}>
        <SheetHeader>
          <SheetTitle>Allowed MCP apps</SheetTitle>
          <SheetDescription>{`Choose which apps members can connect to ${projectName} through its MCP gateways.`}</SheetDescription>
        </SheetHeader>
        <SheetBody>{list}</SheetBody>
        {confirmTurnOff}
      </SheetContent>
    </Sheet>
  );
};
