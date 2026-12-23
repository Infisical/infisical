import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Field } from "@infisical/cipher/ui/field";
import { Tile } from "@infisical/cipher/ui/item";
import { Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { Snippet } from "@infisical/cipher/ui/snippet";
import { SmallText, Text } from "@infisical/cipher/ui/text";

import { mcpAppLabel } from "@app/helpers/agentVaultMcpApps";
import type { TMcpGatewayConnectOption } from "@app/helpers/agentVaultMcpGateways";
import {
  AgentVaultSessionScope,
  AgentVaultSessionSource,
  AgentVaultSessionStatus
} from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultSessionList } from "@app/hooks/api/agentVault/queries";
import type { TAgentVaultMcpApp } from "@app/hooks/api/agentVault/types";

import { PickerBackTitle } from "../../components/picker-back-title";
import { useV4Adapter } from "../../data/adapters";
import {
  CONNECT_APP_GUIDES,
  isOtherGuidesApp,
  mcpServerNameOf,
  OTHER_APP,
  type TConnectAppGuide,
  type TConnectAppStep
} from "./connect-app-guides";
import { McpAppMedia } from "./mcp-app";

import css from "./connect-app.module.css";

export const ConnectAppTiles = ({ onSelect }: { onSelect: (guide: TConnectAppGuide) => void }) => (
  // The six apps fill two rows of three.
  <Grid columns={3} min="tile" gap={8}>
    {CONNECT_APP_GUIDES.map((guide) => (
      <Tile
        key={guide.key}
        layout="stacked"
        title={guide.name}
        description={guide.hint}
        media={
          <McpAppMedia
            app={{ name: guide.name, host: "", key: guide.key === OTHER_APP ? null : guide.key }}
            size="md"
          />
        }
        onClick={() => onSelect(guide)}
      />
    ))}
  </Grid>
);

/**
 * The guide's app once it signs in. That happens in another window, so this looks when the user comes back to this one.
 * Mount it per attempt: a sign-in from before then, even one the cached list doesn't have yet, isn't this one.
 */
const useNewlyConnectedApp = (orgId: string, projectId: string, guide: TConnectAppGuide) => {
  const [knownIds, setKnownIds] = useState<ReadonlySet<string>>();
  const newSignIns = (list?: TAgentVaultSessionList) =>
    knownIds && list ? list.sessions.filter(({ id, client }) => client && !knownIds.has(id)) : [];
  const findConnected = (list?: TAgentVaultSessionList) =>
    newSignIns(list).find(({ client }) => client && !isOtherGuidesApp(guide, client));
  const agentVault = useV4Adapter("agentVault");
  const refreshSessions = agentVault.useRefreshSessions(orgId, projectId);
  const { data, error, isFetchedAfterMount, refetch } = agentVault.useSessions(
    orgId,
    projectId,
    {
      scope: AgentVaultSessionScope.Mine,
      sources: [AgentVaultSessionSource.App],
      statuses: [AgentVaultSessionStatus.Active],
      limit: 50
    },
    {
      fresh: true,
      pollUntil: (list) => Boolean(findConnected(list))
    }
  );
  // A failed fetch also counts as fetched, with the cached list still in data.
  if (data && isFetchedAfterMount && !error && !knownIds)
    setKnownIds(new Set(data.sessions.map((session) => session.id)));
  useEffect(() => {
    const onReturn = () => {
      if (document.visibilityState === "visible") refetch?.({ cancelRefetch: false });
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [refetch]);
  const newCount = newSignIns(data).length;
  // The page behind the dialog polls far less often, and would still ask for a first agent once this closes.
  useEffect(() => {
    if (newCount) refreshSessions();
  }, [newCount]);
  return findConnected(data)?.client ?? null;
};

/** Watches for the guide's app to sign in. Give it the guide's key, so that each app starts a new attempt. */
const SignInCheck = ({
  orgId,
  projectId,
  guide,
  onConnected
}: {
  orgId: string;
  projectId: string;
  guide: TConnectAppGuide;
  onConnected: (app: TAgentVaultMcpApp) => void;
}) => {
  const connected = useNewlyConnectedApp(orgId, projectId, guide);
  useEffect(() => {
    if (connected) onConnected(connected);
  }, [connected]);
  return null;
};

const GuideStep = ({ step, number }: { step: TConnectAppStep; number: number }) => (
  <li className={css.step}>
    <span className={css.number} aria-hidden>
      {number}
    </span>
    <Stack gap={8} className={css.stepBody}>
      <Stack gap={2}>
        <Text>{step.title}</Text>
        {step.detail && <SmallText muted>{step.detail}</SmallText>}
      </Stack>
      {step.copies?.map(({ label, value, isCommand }) => {
        const snippet = (
          <Snippet
            key={label}
            label={label}
            value={value}
            prompt={isCommand ? "$" : undefined}
            maxLines={isCommand ? 4 : undefined}
          />
        );
        if (step.copies?.length === 1) return snippet;
        return (
          <Field key={label} label={label} wide>
            {snippet}
          </Field>
        );
      })}
      {step.link && (
        <Inline>
          <Button variant="outline" size="sm" asChild>
            <a href={step.link.href} target="_blank" rel="noopener noreferrer">
              {step.link.label}
            </a>
          </Button>
        </Inline>
      )}
    </Stack>
  </li>
);

type TConnectAppProps = {
  orgId: string;
  projectId: string;
  /** The MCP gateways apps can sign in through now. Without a picker, the dialog needs at least one. */
  endpoints: TMcpGatewayConnectOption[];
  /** The app to open on. Without one the dialog starts from the list of apps. */
  guide?: TConnectAppGuide;
  /** Replaces the list of apps, for a page that offers other kinds of agent beside them. */
  picker?: (onSelectApp: (guide: TConnectAppGuide) => void) => ReactNode;
};

// The header, body and footer have to be direct children of DialogContent, or a fragment in it: inside a component of
// their own, Cipher can't tell them apart and scrolls the footer with the body.
const ConnectAppContent = ({
  orgId,
  projectId,
  endpoints,
  guide: initialGuide,
  picker,
  onClose
}: TConnectAppProps & { onClose: () => void }) => {
  const [guide, setGuide] = useState(initialGuide);
  const [selectedId, setSelectedId] = useState<string>();
  const [connected, setConnected] = useState<TAgentVaultMcpApp>();
  const { data: project } = useV4Adapter("access").useProject(projectId);
  const serverName = mcpServerNameOf(project?.slug);
  const endpoint: TMcpGatewayConnectOption | undefined =
    endpoints.find((option) => option.id === selectedId) ?? endpoints[0];

  if (connected)
    return (
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>{mcpAppLabel(connected)} is connected</DialogTitle>
          <DialogDescription>
            It can use your MCP services now, and it never sees their credentials.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Field label="Try asking it" wide>
            <Snippet label="prompt" value={`What tools do you have from ${serverName}?`} />
          </Field>
        </DialogBody>
        <DialogFooter>
          <Button variant="accent" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    );

  if (!guide || !endpoint)
    return (
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>{picker ? "Connect an agent" : "Connect an app"}</DialogTitle>
          <DialogDescription>Choose where you want to use your services.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {picker ? picker(setGuide) : <ConnectAppTiles onSelect={setGuide} />}
        </DialogBody>
      </DialogContent>
    );

  const isOther = guide.key === OTHER_APP;
  const title = (
    <Inline gap={8} align="center">
      <DialogTitle>{isOther ? "Connect another app" : `Connect ${guide.name}`}</DialogTitle>
      <DocumentationLink
        href={guide.docsUrl}
        subject={isOther ? "MCP gateways" : `connecting ${guide.name}`}
      />
    </Inline>
  );
  return (
    <DialogContent size="md">
      <DialogHeader>
        {initialGuide ? (
          title
        ) : (
          <PickerBackTitle label="Choose another app" onBack={() => setGuide(undefined)}>
            {title}
          </PickerBackTitle>
        )}
        <DialogDescription>
          {isOther ? "The app" : guide.name} signs in as you and can use only your services.
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        <SignInCheck
          key={guide.key}
          orgId={orgId}
          projectId={projectId}
          guide={guide}
          onConnected={setConnected}
        />
        <Stack gap={20}>
          {endpoints.length > 1 && (
            <Field label="MCP gateway" wide>
              <Combobox
                label="MCP gateway"
                options={endpoints.map((option) => ({ value: option.id, label: option.name }))}
                value={endpoint.id}
                onValueChange={(next) => setSelectedId(next ?? undefined)}
              />
            </Field>
          )}
          <ol className={css.steps}>
            {guide.steps({ name: serverName, url: endpoint.url ?? "" }).map((step, index) => (
              <GuideStep key={step.title} step={step} number={index + 1} />
            ))}
          </ol>
          {guide.note && <SmallText muted>{guide.note}</SmallText>}
        </Stack>
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          Close
        </Button>
      </DialogFooter>
    </DialogContent>
  );
};

/** Walks through connecting an app and says so once it has signed in. */
export const ConnectAppDialog = ({
  open,
  onOpenChange,
  ...props
}: TConnectAppProps & { open: boolean; onOpenChange: (open: boolean) => void }) => {
  const isOpen = open && (Boolean(props.picker) || props.endpoints.length > 0);
  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      {isOpen && <ConnectAppContent {...props} onClose={() => onOpenChange(false)} />}
    </Dialog>
  );
};
