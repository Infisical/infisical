import { AWS_ACM_SCAN } from "./pki-discovery-aws-acm-scan-fns";
import { LINUX_SERVER_SCAN, THostScanDefinition } from "./pki-discovery-host-scan-fns";
import { KUBERNETES_SCAN } from "./pki-discovery-kubernetes-scan-fns";
import {
  PkiDiscoveryType,
  TAwsAcmTargetConfig,
  TKubernetesTargetConfig,
  TLinuxServerTargetConfig,
  TWindowsServerTargetConfig
} from "./pki-discovery-types";
import { WINDOWS_SERVER_SCAN } from "./pki-discovery-windows-scan-fns";

// Every discovery type that runs through executeHostScan. The service validates and the queue dispatches from this map.
export const HOST_DISCOVERY_TYPES = {
  [PkiDiscoveryType.LinuxServer]: LINUX_SERVER_SCAN,
  [PkiDiscoveryType.WindowsServer]: WINDOWS_SERVER_SCAN,
  [PkiDiscoveryType.Kubernetes]: KUBERNETES_SCAN,
  [PkiDiscoveryType.AwsAcm]: AWS_ACM_SCAN
} as const;

export type THostDiscoveryType = keyof typeof HOST_DISCOVERY_TYPES;

export type THostTargetConfig =
  | TLinuxServerTargetConfig
  | TWindowsServerTargetConfig
  | TKubernetesTargetConfig
  | TAwsAcmTargetConfig;

export const isHostDiscoveryType = (discoveryType: string): discoveryType is THostDiscoveryType =>
  Object.hasOwn(HOST_DISCOVERY_TYPES, discoveryType);

// Each definition takes its own config; callers pass a config that type's schema validated, so the map is read through
// the shared config union.
export const getHostScanDefinition = (discoveryType: THostDiscoveryType) =>
  HOST_DISCOVERY_TYPES[discoveryType] as THostScanDefinition<THostTargetConfig>;
