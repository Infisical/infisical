import { useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Badge, type BadgeTone } from "@infisical/cipher/ui/badge";
import { Field } from "@infisical/cipher/ui/field";
import type { IconSource } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { RadioGroup, RadioGroupCard } from "@infisical/cipher/ui/radio-group";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { format } from "date-fns";
import { BanIcon } from "lucide-react";

import type { TGatewayAutoUpdateMode, TGatewayV2 } from "@app/hooks/api/gateways-v2/types";
import {
  formatGatewayCliVersion,
  getGatewayUpdateState,
  isGatewayCliReleaseVersion,
  normalizeGatewayCliVersion,
  type TGatewayUpdateState,
  type TGatewayUpdateStateKind
} from "@app/hooks/api/gateways-v2/utils";

import { readableFailure, saved } from "../../access/toast";
import { Muted } from "../../access/ui";
import { useV4Adapter } from "../../data/adapters";

const UPDATE_STATE_BADGES: Record<
  TGatewayUpdateStateKind,
  { label: string; tone: BadgeTone; icon: IconSource }
> = {
  "organization-off": { label: "Off for org", tone: "soft", icon: BanIcon },
  "update-manually": { label: "Update manually", tone: "warn", icon: "alert-c" },
  "host-off": { label: "Off on host", tone: "warn", icon: "alert-c" },
  failed: { label: "Update failed", tone: "bad", icon: "x" },
  updating: { label: "Updating", tone: "info", icon: "sync" },
  "update-pending": { label: "Update pending", tone: "info", icon: "clock" },
  "up-to-date": { label: "Up to date", tone: "ok", icon: "check-c" }
};

const UpdateStatus = ({ state }: { state: TGatewayUpdateState }) => {
  const { label, ...badge } = UPDATE_STATE_BADGES[state.kind];
  return (
    <Badge {...badge} reason={state.detail}>
      {label}
    </Badge>
  );
};

const RunningVersion = ({ gateway }: { gateway: TGatewayV2 }) => {
  if (!gateway.cliVersionReportedAt) return null;
  // A report with no version comes only from a CLI release too old to send one.
  if (!gateway.cliVersion)
    return (
      <Tooltip content="This gateway runs an Infisical CLI release that doesn't report its version. Upgrade it to v0.43.131 or later to see the exact version here.">
        <span>
          <Muted>(older than v0.43.131)</Muted>
        </span>
      </Tooltip>
    );
  return (
    <Tooltip
      content={`The version the gateway runs, as it reported on ${format(new Date(gateway.cliVersionReportedAt), "PPpp")}.`}
    >
      <span>({formatGatewayCliVersion(gateway.cliVersion)})</span>
    </Tooltip>
  );
};

const modeLabel = ({ mode, pinnedVersion }: TGatewayV2["autoUpdate"]) => {
  if (mode === "pinned" && pinnedVersion) return `Pinned to v${pinnedVersion}`;
  return mode === "manual" ? "Manual updates" : "Latest release";
};

export const GatewayVersion = ({ gateway }: { gateway: TGatewayV2 }) => {
  const { mode, pinnedVersion } = gateway.autoUpdate;
  const state = getGatewayUpdateState(gateway);
  return (
    <Inline gap={8} align="center">
      <span>
        {modeLabel(gateway.autoUpdate)}
        {!(mode === "pinned" && gateway.cliVersion === pinnedVersion) && (
          <>
            {" "}
            <RunningVersion gateway={gateway} />
          </>
        )}
      </span>
      {state && <UpdateStatus state={state} />}
    </Inline>
  );
};

export const GatewayVersionDialog = ({
  gateway,
  onClose
}: {
  gateway: TGatewayV2;
  onClose: () => void;
}) => {
  const updateGateway = useV4Adapter("networking").useUpdateGateway();
  const current = gateway.autoUpdate;
  const [mode, setMode] = useState<TGatewayAutoUpdateMode>(current.mode);
  const [version, setVersion] = useState(
    current.pinnedVersion ??
      (gateway.cliVersion && isGatewayCliReleaseVersion(gateway.cliVersion)
        ? gateway.cliVersion
        : "")
  );
  const completed = useRef(false);
  const pinnedVersion = normalizeGatewayCliVersion(version);
  const isDirty =
    mode !== current.mode || (mode === "pinned" && pinnedVersion !== current.pinnedVersion);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty,
    onDiscard: onClose
  });

  const save = async () => {
    if (isDirty) {
      await updateGateway
        .mutateAsync({
          gatewayId: gateway.id,
          autoUpdate: mode === "pinned" ? { mode, pinnedVersion } : { mode }
        })
        .catch(readableFailure("Couldn't change the gateway version."));
      saved(
        {
          latest: "Gateway now follows the latest release",
          pinned: `Gateway pinned to v${pinnedVersion}`,
          manual: "Gateway set to manual updates"
        }[mode]
      );
    }
    completed.current = true;
    onClose();
  };

  return (
    <>
      <MultiStep
        variant="dialog"
        open
        title="Gateway version"
        description="Choose which Infisical CLI version this gateway runs."
        completeLabel="Save"
        onOpenChange={(open) => {
          if (open) return;
          if (completed.current) onClose();
          else requestDiscard();
        }}
        onComplete={save}
        steps={[
          {
            title: "Version",
            validate: () =>
              mode !== "pinned" || isGatewayCliReleaseVersion(pinnedVersion)
                ? true
                : {
                    fields: { version: "Enter an Infisical CLI release version, such as 0.45.19" }
                  },
            content: (
              <Stack gap={16}>
                <RadioGroup
                  aria-label="Version"
                  value={mode}
                  onValueChange={(value) => setMode(value as TGatewayAutoUpdateMode)}
                >
                  <RadioGroupCard
                    value="latest"
                    title="Latest release"
                    description="Update to each new Infisical CLI release 48 hours after it's published."
                  />
                  <RadioGroupCard
                    value="pinned"
                    title="Pinned version"
                    description="Keep the gateway on one release, even if someone installs a newer one on its host."
                  />
                  <RadioGroupCard
                    value="manual"
                    title="Manual updates"
                    description="Infisical doesn't update the gateway. It keeps the version it runs until someone installs another one on its host."
                  />
                </RadioGroup>
                {mode === "pinned" && (
                  <Field label="Version" name="version">
                    <Input
                      value={version}
                      placeholder="0.45.19"
                      autoComplete="off"
                      onChange={(event) => setVersion(event.target.value)}
                    />
                  </Field>
                )}
              </Stack>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        description="Your gateway version change will be lost."
      />
    </>
  );
};
