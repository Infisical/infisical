import type { FieldValues } from "react-hook-form";

import { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { AppConnectionPreset } from "@app/pages/v4/components/app-connection-form";

import { CLOUD_PRESETS } from "./presets/cloud";
import { CORE_PRESETS } from "./presets/core";
import { DATABASE_PRESETS } from "./presets/databases";
import { DEPLOY_PRESETS } from "./presets/deploy";
import { INFRASTRUCTURE_PRESETS } from "./presets/infrastructure";
import { SERVICE_PRESETS } from "./presets/services";

export const CONNECTION_PRESETS: Partial<Record<AppConnection, AppConnectionPreset>> = {
  ...CORE_PRESETS,
  ...CLOUD_PRESETS,
  ...DATABASE_PRESETS,
  ...INFRASTRUCTURE_PRESETS,
  ...DEPLOY_PRESETS,
  ...SERVICE_PRESETS
};

type ConnectionGateway = {
  required?: boolean;
  /** Main shows the field only while the plan includes gateways. */
  planGated?: boolean;
  description?: string;
  /** Main shows the field only while this returns true; a hidden gateway is sent as none. */
  visible?: (values: FieldValues) => boolean;
};

const unreachable = (target: string) =>
  `Route requests through a gateway when your ${target} isn't reachable from the internet.`;

/** Apps whose main form offers a gateway. */
export const CONNECTION_GATEWAYS: Partial<Record<AppConnection, ConnectionGateway>> = {
  [AppConnection.ADCS]: { required: true },
  [AppConnection.AzureKeyVault]: { planGated: true },
  [AppConnection.Chef]: {},
  [AppConnection.ClickHouse]: { planGated: true },
  [AppConnection.Coolify]: { description: unreachable("Coolify instance") },
  [AppConnection.Databricks]: { description: unreachable("Databricks workspace") },
  [AppConnection.F5BigIp]: {},
  [AppConnection.GitHub]: {
    planGated: true,
    visible: (values) => values.credentials?.instanceType === "server"
  },
  [AppConnection.HCVault]: { planGated: true },
  [AppConnection.Redfish]: {},
  [AppConnection.Imperva]: {
    description:
      "Route Imperva API calls through a gateway when outbound traffic must leave from a fixed network."
  },
  [AppConnection.Jenkins]: { description: unreachable("Jenkins instance") },
  [AppConnection.Jira]: { description: unreachable("Jira instance") },
  [AppConnection.KempLoadMaster]: {},
  [AppConnection.Kubernetes]: {
    required: true,
    description:
      "A gateway inside the cluster, or for a service account token, a gateway that can reach the cluster's API server."
  },
  [AppConnection.LDAP]: { planGated: true },
  [AppConnection.MsSql]: { planGated: true },
  [AppConnection.MySql]: { planGated: true },
  [AppConnection.NetScaler]: {},
  [AppConnection.NutanixPrismCentral]: {},
  [AppConnection.OracleDB]: { planGated: true },
  [AppConnection.PaloAltoNetworks]: {},
  [AppConnection.Portainer]: { description: unreachable("Portainer instance") },
  [AppConnection.Postgres]: { planGated: true },
  [AppConnection.PowerDns]: { description: unreachable("PowerDNS server") },
  [AppConnection.Rfc2136]: {
    description:
      "Route updates through a gateway when your DNS server isn't reachable from the internet."
  },
  [AppConnection.SMB]: { planGated: true },
  [AppConnection.SSH]: { planGated: true },
  [AppConnection.VenafiTpp]: { planGated: true },
  [AppConnection.WinRM]: { required: true }
};
