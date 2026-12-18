import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { DataList } from "@infisical/cipher/ui/list";
import { Switch } from "@infisical/cipher/ui/switch";
import { format } from "date-fns";

import { ProjectPermissionCertificateAuthorityActions } from "@app/context/ProjectPermissionContext/types";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { caTypeToNameMap } from "@app/hooks/api/ca/constants";
import { CaStatus, CaType, InternalCaType } from "@app/hooks/api/ca/enums";
import type { TInternalCertificateAuthority } from "@app/hooks/api/ca/types";
import {
  certKeyAlgorithmToNameMap,
  compositeClassicalKeyNameMap
} from "@app/hooks/api/certificates/constants";
import { CertKeySource } from "@app/hooks/api/signers/types";

import { failed, saved } from "../../access/toast";
import { providerMedia } from "../../components/provider-label";
import { useV4Adapter } from "../../data/adapters";
import { TruncatedValue } from "../../networking/truncated-value";
import {
  CA_DELETE_PROTECTION_DESCRIPTION,
  caBlock,
  useCaScope
} from "../CertificateAuthoritiesPage/scope";
import { CaStatusBadge } from "../CertificateAuthoritiesPage/shared";

type Configuration = TInternalCertificateAuthority["configuration"];

const KEY_SOURCE_LABELS: Record<CertKeySource, string> = {
  [CertKeySource.Infisical]: "Infisical",
  [CertKeySource.Hsm]: "HSM",
  [CertKeySource.AwsKms]: "AWS KMS"
};

const classicalKeyPrefix = (config: Configuration) =>
  config.postQuantumExternalKeyId
    ? `${(compositeClassicalKeyNameMap as Record<string, string | undefined>)[config.keyAlgorithm] ?? ""} `
    : "";

const hsmItems = (config: Configuration) => {
  const prefix = classicalKeyPrefix(config);
  return [
    ["HSM connector", config.hsmConnectorName ?? config.hsmConnectorId ?? "None"] as const,
    ...(config.postQuantumExternalKeyId
      ? [
          [
            "HSM ML-DSA key label",
            <code key="pq-label">{config.postQuantumExternalKeyId}</code>
          ] as const
        ]
      : []),
    ...(config.externalKeyId
      ? [[`HSM ${prefix}key label`, <code key="label">{config.externalKeyId}</code>] as const]
      : [])
  ];
};

const kmsItems = (config: Configuration) => {
  const prefix = classicalKeyPrefix(config);
  return [
    ["Connection", config.appConnectionName ?? config.appConnectionId ?? "None"] as const,
    ...(config.externalKeyId
      ? [
          ["Region", config.region ?? "None"] as const,
          ...(config.postQuantumExternalKeyId
            ? [
                [
                  "ML-DSA key ARN",
                  <TruncatedValue
                    key="pq-arn"
                    value={config.postQuantumExternalKeyId}
                    copyLabel="Copy ML-DSA key ARN to clipboard"
                  />
                ] as const
              ]
            : []),
          [
            prefix ? `${prefix}key ARN` : "Key ARN",
            <TruncatedValue
              key="arn"
              value={config.externalKeyId}
              copyLabel="Copy key ARN to clipboard"
            />
          ] as const
        ]
      : [])
  ];
};

const keyLocationItems = (config: Configuration, keySource: CertKeySource) => {
  if (keySource === CertKeySource.Hsm) return hsmItems(config);
  if (keySource === CertKeySource.AwsKms) return kmsItems(config);
  return [];
};

const ParentCaLink = ({ href, label }: { href: string; label: string }) => (
  <Button variant="link" asChild>
    <a href={href}>{label}</a>
  </Button>
);

const parentItems = (ca: TInternalCertificateAuthority, org: string, parentName?: string) => {
  const { parentCaId, type } = ca.configuration;
  if (type === InternalCaType.ROOT || ca.status === CaStatus.PENDING_CERTIFICATE) return [];
  return [
    [
      "Parent CA",
      parentCaId ? (
        <ParentCaLink
          key="parent"
          href={`${org}/ca/${parentCaId}`}
          label={parentName ?? parentCaId}
        />
      ) : (
        "External"
      )
    ] as const
  ];
};

const subjectItems = (ca: TInternalCertificateAuthority) =>
  (
    [
      ["Common name (CN)", ca.configuration.commonName],
      ["Organization (O)", ca.configuration.organization],
      ["Organizational unit (OU)", ca.configuration.ou],
      ["Country (C)", ca.configuration.country],
      ["State or province (ST)", ca.configuration.province],
      ["Locality (L)", ca.configuration.locality]
    ] as const
  ).filter(([, value]) => Boolean(value));

export const CaDetailsCard = ({
  ca,
  org,
  parentName
}: {
  ca: TInternalCertificateAuthority;
  org: string;
  parentName?: string;
}) => {
  const keySource = ca.configuration.keySource ?? CertKeySource.Infisical;
  return (
    <Card variant="framed" title="Details">
      <DataList
        variant="props"
        density="compact"
        items={[
          ["CA type", caTypeToNameMap[ca.configuration.type]],
          ["Status", <CaStatusBadge key="status" status={ca.status} />],
          ["CA ID", <TruncatedValue key="id" value={ca.id} copyLabel="Copy CA ID to clipboard" />],
          ...parentItems(ca, org, parentName),
          [
            "Key algorithm",
            certKeyAlgorithmToNameMap[ca.configuration.keyAlgorithm] ??
              ca.configuration.keyAlgorithm
          ],
          [
            "Key source",
            <Badge
              key="source"
              size="sm"
              tone={keySource === CertKeySource.Infisical ? "outline" : "info"}
              media={
                keySource === CertKeySource.AwsKms
                  ? providerMedia("app-connection", AppConnection.AWS)
                  : undefined
              }
            >
              {KEY_SOURCE_LABELS[keySource]}
            </Badge>
          ],
          ...keyLocationItems(ca.configuration, keySource),
          ...(ca.configuration.notAfter
            ? [["Expires", format(new Date(ca.configuration.notAfter), "MMM d, yyyy")] as const]
            : []),
          ...subjectItems(ca)
        ]}
      />
    </Card>
  );
};

export const CaSettingsCard = ({ ca }: { ca: TInternalCertificateAuthority }) => {
  const { permission } = useCaScope();
  const update = useV4Adapter("certificateAuthorities").useUpdateCa();
  const editBlock = caBlock(permission, ProjectPermissionCertificateAuthorityActions.Edit, ca.name);

  const save = async (checked: boolean) => {
    try {
      await update.mutateAsync({
        id: ca.id,
        type: CaType.INTERNAL,
        hasDeleteProtection: checked
      });
      saved(`Delete protection turned ${checked ? "on" : "off"}`);
    } catch (error) {
      failed("Could not update delete protection", error);
    }
  };

  return (
    <Card variant="framed" title="Settings">
      <Switch
        layout="row"
        label="Delete protection"
        description={CA_DELETE_PROTECTION_DESCRIPTION}
        checked={ca.hasDeleteProtection}
        disabledReason={editBlock ?? (update.isPending ? "Saving" : undefined)}
        onCheckedChange={(checked) => save(checked)}
      />
    </Card>
  );
};
