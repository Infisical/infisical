import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Link } from "@tanstack/react-router";
import { z } from "zod";

import {
  OrgGatewayPoolPermissionActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import type { TGatewayV2 } from "@app/hooks/api/gateways-v2/types";
import type { THsmConnector } from "@app/hooks/api/hsmConnectors/types";
import { slugSchema } from "@app/lib/schemas";

import { useOrgPermission } from "../../access/permissions";
import { errorMessage } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import type { HsmPlan } from "../../data/cert-manager-settings/contract-hsm";
import { orgHref, useGo } from "../../links";
import {
  gatewayRouteOptions,
  noGatewayPoolsHint,
  useGatewaySetUpAction
} from "../../networking/gateway-picker";

export const HSM_DOCS_URL =
  "https://infisical.com/docs/documentation/platform/pki/settings/hsm-connectors";

export const DEFAULT_KEY_PREFIX = "infisical-";

export const nameSchema = slugSchema({ min: 1, max: 32, field: "Name" });
export const descriptionSchema = z
  .string()
  .trim()
  .max(256, "Use 256 characters or fewer")
  .optional();
export const routeSchema = z.string().min(1, "Pick a gateway that can reach your HSM");
export const slotLabelSchema = z
  .string()
  .min(1, "Enter the slot label")
  .max(128, "Use 128 characters or fewer");
export const pinSchema = z.string().min(1, "Enter the PIN").max(512, "Use 512 characters or fewer");
export const keyPrefixSchema = z.string().trim().max(64, "Use 64 characters or fewer").optional();

const ROUND_TRIP_FAILURE = /^Test round trip failed \(([a-z0-9_]+)\): (.+)$/s;

export const verifyFailure = (
  error: unknown,
  fallback: string
): { field?: "pin" | "slotLabel"; message: string } => {
  const message = errorMessage(error) ?? fallback;
  const match = ROUND_TRIP_FAILURE.exec(message);
  if (!match) return { message };
  const [, code, detail] = match;
  if (code.startsWith("pin_")) return { field: "pin", message: detail };
  if (code.includes("slot") || code.includes("token"))
    return { field: "slotLabel", message: detail };
  return { message: detail };
};

export const firstIssue = (schema: z.ZodTypeAny, value: unknown) => {
  const result = schema.safeParse(value);
  return result.success ? undefined : result.error.issues[0]?.message;
};

export const routeOf = (connector: Pick<THsmConnector, "gatewayId" | "gatewayPoolId">) => {
  if (connector.gatewayId) return `gateway:${connector.gatewayId}`;
  if (connector.gatewayPoolId) return `pool:${connector.gatewayPoolId}`;
  return "";
};

export const routeIds = (route: string) => {
  const [kind, id] = route.split(":");
  return {
    gatewayId: kind === "gateway" ? id : undefined,
    gatewayPoolId: kind === "pool" ? id : undefined
  };
};

const isHsmCapable = (gateway: TGatewayV2) => gateway.capabilities?.pkcs11 === true;

export const useHsmRoutes = (plan: HsmPlan, selected: string) => {
  const adapter = useV4Adapter("certManagerSettings");
  const showPools = plan.gatewayPool || plan.requireGatewayPools;
  const selectedGatewayId = routeIds(selected).gatewayId;
  const gatewaysQuery = adapter.useHsmGateways();
  const allGateways = adapter.useHsmAllGateways({ enabled: Boolean(selectedGatewayId) }).data;
  const poolsQuery = adapter.useHsmGatewayPools({ enabled: showPools });
  const listed = (gatewaysQuery.data ?? []).filter(
    (gateway) => isHsmCapable(gateway) || gateway.id === selectedGatewayId
  );
  const unlisted =
    selectedGatewayId && !listed.some((gateway) => gateway.id === selectedGatewayId)
      ? allGateways?.find((gateway) => gateway.id === selectedGatewayId)
      : undefined;
  const gateways = unlisted ? [unlisted, ...listed] : listed;
  const pools = showPools ? (poolsQuery.data ?? []) : [];
  const isPending = gatewaysQuery.isPending || (showPools && poolsQuery.isPending);
  const hasUsableRoute = plan.requireGatewayPools
    ? pools.length > 0
    : pools.length > 0 || gateways.some(isHsmCapable);
  return { gateways, pools, loadedPools: poolsQuery.data, isPending, hasUsableRoute };
};

export const HsmRoutePicker = ({
  plan,
  value,
  onChange,
  invalid,
  id
}: {
  plan: HsmPlan;
  value: string;
  onChange: (route: string) => void;
  invalid?: boolean;
  id?: string;
}) => {
  const { gateways, pools, loadedPools, isPending } = useHsmRoutes(plan, value);
  const setUpAction = useGatewaySetUpAction(plan.requireGatewayPools);
  return (
    <Combobox
      id={id}
      label="Gateway"
      value={value}
      disabled={isPending}
      invalid={invalid}
      placeholder="Select a gateway or gateway pool"
      searchPlaceholder="Search gateways"
      emptyText={plan.requireGatewayPools ? "No gateway pools yet" : "No gateways yet"}
      footer={setUpAction ?? noGatewayPoolsHint(plan.requireGatewayPools, loadedPools)}
      options={gatewayRouteOptions({
        pools,
        gateways,
        isBlocked: (gatewayId) => plan.requireGatewayPools && value !== `gateway:${gatewayId}`
      })}
      onValueChange={(next) => {
        if (next && next !== value) onChange(next);
      }}
    />
  );
};

export const NoHsmRouteNotice = ({ orgId, plan }: { orgId: string; plan: HsmPlan }) => {
  const go = useGo();
  const { permission } = useOrgPermission();
  const canCreatePool = permission.can(
    OrgGatewayPoolPermissionActions.CreateGatewayPools,
    OrgPermissionSubjects.GatewayPool
  );
  if (plan.requireGatewayPools)
    return (
      <Alert
        tone="info"
        title="No gateway pools exist yet"
        actions={
          canCreatePool && (
            <Button variant="link" asChild>
              <Link
                {...go.link(
                  orgHref(orgId, "/networking?selectedTab=gateways&gatewayView=gateway-pools")
                )}
              >
                Create a pool in Networking
              </Link>
            </Button>
          )
        }
      >
        Your organization requires HSM connectors to use a gateway pool.{" "}
        {canCreatePool
          ? "Add gateways with PKCS#11 support to a pool, then come back to select it."
          : "Ask your organization admin to create a pool with gateways that support PKCS#11, then come back to select it."}
      </Alert>
    );
  return (
    <Alert
      tone="info"
      title={
        <>
          No gateways can reach an HSM yet{" "}
          <DocumentationLink href={HSM_DOCS_URL} subject="HSM connectors" />
        </>
      }
    >
      A gateway with PKCS#11 support must run on a machine that can reach your HSM. Someone with
      network and infrastructure access sets this up.
    </Alert>
  );
};
