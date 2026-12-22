import { Badge, type BadgeTone } from "@infisical/cipher/ui/badge";
import { Combobox, ComboboxFooterAction } from "@infisical/cipher/ui/combobox";
import type { SelectOption } from "@infisical/cipher/ui/select";

import {
  OrgGatewayPermissionActions,
  OrgGatewayPoolPermissionActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import type { TGatewayV2 } from "@app/hooks/api/gateways-v2/types";
import { isGatewayHealthy } from "@app/hooks/api/gateways-v2/utils";

import { useOrgId, useOrgPermission } from "../access/permissions";
import { availableFirst } from "../components/available-first";
import { useV4Adapter } from "../data/adapters";
import { orgHref } from "../links";

export type GatewayPickerValue = { gatewayId: string | null; gatewayPoolId: string | null };

const POOL_REQUIRED_REASON = "Your organization requires a gateway pool";

const poolTone = ({
  memberCount,
  healthyMemberCount
}: {
  memberCount: number;
  healthyMemberCount: number;
}): BadgeTone => {
  if (memberCount === 0) return "soft";
  if (healthyMemberCount === memberCount) return "ok";
  return healthyMemberCount === 0 ? "bad" : "warn";
};

export const gatewayRouteOptions = ({
  pools,
  gateways,
  isBlocked
}: {
  pools: readonly { id: string; name: string; memberCount: number; healthyMemberCount: number }[];
  gateways: readonly (Parameters<typeof isGatewayHealthy>[0] & { id: string; name: string })[];
  isBlocked?: (gatewayId: string) => boolean;
}): SelectOption[] =>
  availableFirst([
    ...pools.map((pool) => ({
      value: `pool:${pool.id}`,
      label: pool.name,
      badge: (
        <Badge tone={poolTone(pool)} dot={pool.memberCount > 0}>
          {pool.memberCount === 0
            ? "No members"
            : `${pool.healthyMemberCount}/${pool.memberCount} healthy`}
        </Badge>
      ),
      group: "Gateway pools"
    })),
    ...gateways.map((gateway) => {
      const blocked = isBlocked?.(gateway.id) ?? false;
      const healthy = isGatewayHealthy(gateway);
      return {
        value: `gateway:${gateway.id}`,
        label: gateway.name,
        description: blocked ? POOL_REQUIRED_REASON : undefined,
        badge: blocked ? undefined : (
          <Badge tone={healthy ? "ok" : "bad"} dot>
            {healthy ? "Online" : "Offline"}
          </Badge>
        ),
        disabled: blocked,
        group: "Individual gateways"
      };
    })
  ]);

export const noGatewayPoolsHint = (
  isPoolRequired: boolean,
  pools: readonly unknown[] | undefined
) =>
  isPoolRequired && pools?.length === 0
    ? "Ask your organization admin to create a gateway pool."
    : undefined;

/** Opens Networking in a new tab, as main does, so the form the picker sits in stays open. */
export const useGatewaySetUpAction = (isPoolRequired: boolean) => {
  const orgId = useOrgId();
  const { permission } = useOrgPermission();
  const refresh = useV4Adapter("networking").useRefreshGatewayRoutes();
  const canSetUp = isPoolRequired
    ? permission.can(
        OrgGatewayPoolPermissionActions.CreateGatewayPools,
        OrgPermissionSubjects.GatewayPool
      )
    : permission.can(OrgGatewayPermissionActions.CreateGateways, OrgPermissionSubjects.Gateway);
  if (!canSetUp) return undefined;
  const href = orgHref(
    orgId,
    `/networking?selectedTab=gateways${isPoolRequired ? "&gatewayView=gateway-pools" : ""}`
  );
  return (
    <ComboboxFooterAction
      icon="plus"
      onClick={() => {
        window.open(href, "_blank", "noopener");
        window.addEventListener("focus", refresh, { once: true });
      }}
    >
      {isPoolRequired ? "Create gateway pool" : "Set up a gateway"}
    </ComboboxFooterAction>
  );
};

export const GatewayPicker = ({
  value,
  onChange,
  id,
  label,
  disabled,
  disabledReason,
  invalid,
  excludeGatewayId,
  allowIndividualGateways,
  required,
  noGatewayLabel = "Internet gateway",
  filterGateway
}: {
  value: GatewayPickerValue;
  onChange: (value: GatewayPickerValue) => void;
  id?: string;
  label: string;
  disabled?: boolean;
  disabledReason?: string;
  invalid?: boolean;
  excludeGatewayId?: string;
  allowIndividualGateways?: boolean;
  /** Leaves out the internet option, for apps that can only be reached through a gateway. */
  required?: boolean;
  noGatewayLabel?: string;
  /** Limits individual gateways to those that can serve the caller. The selected one always stays listed. */
  filterGateway?: (gateway: TGatewayV2) => boolean;
}) => {
  const orgId = useOrgId();
  const networking = useV4Adapter("networking");
  const { data: org } = useV4Adapter("org").useOrganization(orgId);
  const { data: subscription } = networking.useSubscription(orgId);
  const requireGatewayPools = Boolean(org?.requireGatewayPools);
  const isPoolRequired = requireGatewayPools && !allowIndividualGateways;
  const showPools = Boolean(subscription?.gatewayPool) || requireGatewayPools;
  const { data: connected, isPending: gatewaysPending } = networking.useConnectedGateways();
  const { data: allGateways } = networking.useGateways();
  const loadPools = showPools || Boolean(value.gatewayPoolId);
  const { data: pools, isPending: poolsPending } = networking.usePools({ enabled: loadPools });

  const listed = (connected ?? []).filter(
    (gateway) => gateway.id !== excludeGatewayId && (!filterGateway || filterGateway(gateway))
  );
  const unlistedSelected =
    value.gatewayId && !listed.some((gateway) => gateway.id === value.gatewayId)
      ? allGateways?.find((gateway) => gateway.id === value.gatewayId)
      : undefined;
  const gateways = unlistedSelected ? [unlistedSelected, ...listed] : listed;

  const setUpAction = useGatewaySetUpAction(isPoolRequired);
  const emptyText = isPoolRequired ? "No gateway pools yet" : "No gateways yet";

  const options = [
    ...(required ? [] : [{ value: "internet", label: noGatewayLabel }]),
    ...gatewayRouteOptions({
      pools: (pools ?? []).filter((pool) => showPools || pool.id === value.gatewayPoolId),
      gateways,
      isBlocked: (gatewayId) => isPoolRequired && gatewayId !== value.gatewayId
    })
  ];

  let selected = required ? "" : "internet";
  if (value.gatewayPoolId) selected = `pool:${value.gatewayPoolId}`;
  else if (value.gatewayId) selected = `gateway:${value.gatewayId}`;

  return (
    <Combobox
      id={id}
      label={label}
      value={selected}
      invalid={invalid}
      disabled={disabled || gatewaysPending || (loadPools && poolsPending)}
      disabledReason={disabledReason}
      placeholder="Select gateway"
      searchPlaceholder="Search gateways"
      emptyText={emptyText}
      footer={setUpAction ?? noGatewayPoolsHint(isPoolRequired, pools)}
      options={options}
      onValueChange={(next) => {
        if (!next || next === selected) return;
        if (next === "internet") onChange({ gatewayId: null, gatewayPoolId: null });
        else if (next.startsWith("pool:"))
          onChange({ gatewayId: null, gatewayPoolId: next.slice("pool:".length) });
        else onChange({ gatewayId: next.slice("gateway:".length), gatewayPoolId: null });
      }}
    />
  );
};
