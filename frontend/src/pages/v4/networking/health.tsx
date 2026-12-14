import { type ComponentPropsWithRef, type ReactNode, useState } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { SmallText, StatusText } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { Link as RouterLink } from "@tanstack/react-router";
import { format, formatDistanceToNowStrict } from "date-fns";

import type { TGatewayPool } from "@app/hooks/api/gateway-pools/types";
import {
  getGatewayHealthCheckError,
  getGatewayTransportHealth,
  getLastSeenHeartbeat,
  isGatewayHealthy
} from "@app/hooks/api/gateways-v2/utils";

import { useOrgId } from "../access/permissions";
import { toast } from "../access/toast";
import { useV4Adapter } from "../data/adapters";
import { orgHref, useGo } from "../links";
import { Hint, HintCard } from "./hint-card";

type GatewayProbe = {
  heartbeat?: string | null;
  relayId?: string | null;
  directAddress?: string | null;
  directHeartbeat?: string | null;
  heartbeatTTL?: number | null;
};

export const isGatewayRegistered = (gateway: GatewayProbe) =>
  Boolean(
    gateway.directAddress ||
    gateway.relayId ||
    getLastSeenHeartbeat(gateway) ||
    (gateway.heartbeatTTL !== null && gateway.heartbeatTTL !== undefined)
  );

export const lastSeenLabel = (date: string | null | undefined) =>
  date ? `Last seen ${format(new Date(date), "PPp")}` : "No data available";

type HealthSize = "md" | "control-sm";

const HealthLabel = ({
  tone,
  icon,
  size,
  ...props
}: ComponentPropsWithRef<"span"> & {
  tone: "ok" | "bad" | "warn";
  icon: "alert-c" | "check-c" | "x";
  size?: HealthSize;
}) =>
  size ? (
    <Badge {...props} tone={tone} icon={icon} size={size} collapse={size === "control-sm"} />
  ) : (
    <StatusText {...props} tone={tone} icon={icon} />
  );

export const CheckingHealth = () => <StatusText loading>Checking…</StatusText>;

export const useGatewayHealthCheck = () => {
  const heartbeat = useV4Adapter("networking").useTriggerGatewayHeartbeat();
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
  const run = async ({ id }: { id: string }) => {
    setChecking((current) => new Set(current).add(id));
    try {
      await heartbeat.mutateAsync(id);
      toast({ tone: "ok", title: "Health check successful, the gateway is healthy" });
    } catch (error) {
      const { title, text } = getGatewayHealthCheckError(error);
      toast({ tone: "bad", title, description: text });
    } finally {
      setChecking((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  };
  return { isChecking: (id: string) => checking.has(id), run };
};

export const GatewayHealth = ({
  gateway,
  size,
  checking
}: {
  gateway: GatewayProbe;
  size?: HealthSize;
  checking?: boolean;
}) => {
  if (checking) return <CheckingHealth />;
  if (!isGatewayRegistered(gateway))
    return (
      <HealthLabel tone="warn" icon="alert-c" size={size}>
        Unregistered
      </HealthLabel>
    );
  const healthy = isGatewayHealthy({ ...gateway, relayId: gateway.relayId ?? null });
  return (
    <Tooltip content={lastSeenLabel(getLastSeenHeartbeat(gateway))}>
      <HealthLabel
        tone={healthy ? "ok" : "bad"}
        icon={healthy ? "check-c" : "x"}
        size={size}
        tabIndex={0}
      >
        {healthy ? "Healthy" : "Unreachable"}
      </HealthLabel>
    </Tooltip>
  );
};

export const isRelayHealthy = (heartbeat?: string | null) =>
  Boolean(heartbeat) && new Date(heartbeat as string).getTime() > Date.now() - 3_600_000;

export const RelayHealth = ({
  heartbeat,
  size
}: {
  heartbeat?: string | null;
  size?: HealthSize;
}) => {
  if (!heartbeat)
    return (
      <HealthLabel tone="warn" icon="alert-c" size={size}>
        Unregistered
      </HealthLabel>
    );
  const healthy = isRelayHealthy(heartbeat);
  return (
    <Tooltip content={lastSeenLabel(heartbeat)}>
      <HealthLabel
        tone={healthy ? "ok" : "bad"}
        icon={healthy ? "check-c" : "x"}
        size={size}
        tabIndex={0}
      >
        {healthy ? "Healthy" : "Unreachable"}
      </HealthLabel>
    </Tooltip>
  );
};

export const PoolHealth = ({
  pool
}: {
  pool: Pick<TGatewayPool, "memberCount" | "healthyMemberCount">;
}) => {
  if (pool.memberCount === 0) return <Badge tone="soft">No members</Badge>;
  let tone: "ok" | "bad" | "warn" = "warn";
  if (pool.healthyMemberCount === 0) tone = "bad";
  if (pool.healthyMemberCount === pool.memberCount) tone = "ok";
  return (
    <Badge tone={tone}>
      {pool.healthyMemberCount}/{pool.memberCount} healthy
    </Badge>
  );
};

const GATEWAY_DOCS =
  "https://infisical.com/docs/documentation/platform/gateways/gateway-deployment";
const RELAY_DOCS = "https://infisical.com/docs/documentation/platform/gateways/relay-deployment";

type HealthState = "healthy" | "unreachable" | "unregistered";

const HEALTH_LOOK: Record<
  HealthState,
  { tone: "ok" | "bad" | "warn"; icon: "check-c" | "x" | "alert-c"; label: string }
> = {
  healthy: { tone: "ok", icon: "check-c", label: "Healthy" },
  unreachable: { tone: "bad", icon: "x", label: "Unreachable" },
  unregistered: { tone: "warn", icon: "alert-c", label: "Unregistered" }
};

const heartbeatText = (date: string | null | undefined) =>
  date
    ? `${formatDistanceToNowStrict(new Date(date), { addSuffix: true })} (${format(new Date(date), "MMM d, p")})`
    : "None received";

const HealthCard = ({
  state,
  docs,
  docsSubject,
  meaning,
  heartbeats,
  heartbeat,
  actions
}: {
  state: HealthState;
  docs: string;
  docsSubject: string;
  meaning: string;
  heartbeats?: [string, ReactNode][];
  heartbeat?: ReactNode;
  actions?: ReactNode;
}) => (
  <Stack gap={12}>
    <Stack gap={4}>
      <Inline gap={4} align="center" wrap={false}>
        <StatusText tone={HEALTH_LOOK[state].tone} icon={HEALTH_LOOK[state].icon} size="md">
          {HEALTH_LOOK[state].label}
        </StatusText>
        <DocumentationLink href={docs} subject={docsSubject} />
      </Inline>
      <SmallText muted>{meaning}</SmallText>
    </Stack>
    {(heartbeat || heartbeats) && (
      <Stack gap={4}>
        <SmallText muted>Last heartbeat</SmallText>
        {heartbeats ? (
          <DataList variant="inline" density="compact" labelWidth="cell-min" items={heartbeats} />
        ) : (
          <SmallText>{heartbeat}</SmallText>
        )}
      </Stack>
    )}
    {actions && (
      <Inline gap={12} align="center">
        {actions}
      </Inline>
    )}
  </Stack>
);

const HealthTrigger = ({ state }: { state: HealthState }) => (
  <StatusText tone={HEALTH_LOOK[state].tone} icon={HEALTH_LOOK[state].icon}>
    <Hint>{HEALTH_LOOK[state].label}</Hint>
  </StatusText>
);

export const GatewayHealthCell = ({
  gateway,
  checking,
  onCheck
}: {
  gateway: GatewayProbe & { id: string };
  checking?: boolean;
  onCheck?: () => void;
}) => {
  const orgId = useOrgId();
  const go = useGo();
  if (checking) return <CheckingHealth />;
  const detailsLink = go.link(orgHref(orgId, `/networking/gateways/${gateway.id}`));
  if (!isGatewayRegistered(gateway))
    return (
      <HintCard trigger={<HealthTrigger state="unregistered" />}>
        <HealthCard
          state="unregistered"
          docs={GATEWAY_DOCS}
          docsSubject="gateway deployment"
          meaning="This gateway hasn't connected to Infisical yet. Run its deployment command on the host to register it."
          actions={
            <Button asChild variant="outline" size="sm">
              <RouterLink {...detailsLink}>Deploy gateway</RouterLink>
            </Button>
          }
        />
      </HintCard>
    );
  const healthy = isGatewayHealthy({ ...gateway, relayId: gateway.relayId ?? null });
  const transports = getGatewayTransportHealth(gateway);
  const state = healthy ? "healthy" : "unreachable";
  return (
    <HintCard trigger={<HealthTrigger state={state} />}>
      <HealthCard
        state={state}
        docs={GATEWAY_DOCS}
        docsSubject="gateway deployment"
        meaning={
          healthy
            ? "Heartbeats are arriving on schedule, so resources can connect through this gateway."
            : "No heartbeat arrived in time, so resources can't connect through this gateway. Check that it's running and can reach Infisical."
        }
        heartbeats={
          transports.length
            ? transports.map((transport) => [
                transport.label,
                <StatusText
                  key={transport.transport}
                  tone={transport.isHealthy ? "ok" : "bad"}
                  icon={transport.isHealthy ? "check-c" : "x"}
                >
                  {heartbeatText(transport.probedAt)}
                </StatusText>
              ])
            : undefined
        }
        heartbeat={transports.length ? undefined : heartbeatText(getLastSeenHeartbeat(gateway))}
        actions={
          onCheck && (
            <Button variant="outline" size="sm" onClick={onCheck}>
              Run health check
            </Button>
          )
        }
      />
    </HintCard>
  );
};

export const RelayHealthCell = ({
  relay
}: {
  relay: { id: string; heartbeat?: string | null; orgId?: string | null };
}) => {
  const orgId = useOrgId();
  const go = useGo();
  if (!relay.heartbeat)
    return (
      <HintCard trigger={<HealthTrigger state="unregistered" />}>
        <HealthCard
          state="unregistered"
          docs={RELAY_DOCS}
          docsSubject="relay deployment"
          meaning={
            relay.orgId
              ? "This relay hasn't connected to Infisical yet. Run its deployment command on the relay host to register it."
              : "This relay hasn't connected to Infisical yet."
          }
          actions={
            relay.orgId && (
              <Button asChild variant="outline" size="sm">
                <RouterLink {...go.link(orgHref(orgId, `/networking/relays/${relay.id}`))}>
                  Deploy relay
                </RouterLink>
              </Button>
            )
          }
        />
      </HintCard>
    );
  const healthy = isRelayHealthy(relay.heartbeat);
  const state = healthy ? "healthy" : "unreachable";
  return (
    <HintCard trigger={<HealthTrigger state={state} />}>
      <HealthCard
        state={state}
        docs={RELAY_DOCS}
        docsSubject="relay deployment"
        meaning={
          healthy
            ? "The relay sent a heartbeat in the last hour, so gateways can route through it."
            : "No heartbeat in the last hour, so gateways can't route through this relay. Check that it's running and its host is reachable."
        }
        heartbeat={heartbeatText(relay.heartbeat)}
      />
    </HintCard>
  );
};
