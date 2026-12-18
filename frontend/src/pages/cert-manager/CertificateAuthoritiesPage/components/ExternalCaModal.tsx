import { useEffect, useMemo, useRef, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import slugify from "@sindresorhus/slugify";
import { ArrowLeftIcon, Loader2Icon, Lock, type LucideIcon, Search } from "lucide-react";

import {
  ExternalCertificateAuthoritiesUpgradeIntent,
  useUpgradeGate
} from "@app/components/license/UpgradeGate";
import { createNotification } from "@app/components/notifications";
import {
  Badge,
  Button,
  DiscardChangesAlertDialog,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  ProviderIcon,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Toggle
} from "@app/components/v3";
import { useProject, useSubscription } from "@app/context";
import {
  TAvailableAppConnection,
  useListAvailableAppConnections
} from "@app/hooks/api/appConnections";
import { useAzureDNSConnectionListZones } from "@app/hooks/api/appConnections/azure-dns";
import { useCloudflareConnectionListZones } from "@app/hooks/api/appConnections/cloudflare";
import {
  useDigiCertConnectionListOrganizations,
  useDigiCertConnectionListProducts,
  useDigiCertConnectionOrgValidation
} from "@app/hooks/api/appConnections/digicert";
import { useDNSMadeEasyConnectionListZones } from "@app/hooks/api/appConnections/dns-made-easy";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { usePowerDnsConnectionListZones } from "@app/hooks/api/appConnections/powerdns";
import { useUltraDNSConnectionListZones } from "@app/hooks/api/appConnections/ultradns";
import {
  AcmeDnsProvider,
  CaStatus,
  CaType,
  GoDaddyProductType,
  useCreateCa,
  useGetCa,
  useUpdateCa
} from "@app/hooks/api/ca";
import {
  DigiCertCaPurpose,
  TCreateCertificateAuthorityDTO,
  TUnifiedCertificateAuthority,
  TUpdateCertificateAuthorityDTO
} from "@app/hooks/api/ca/types";
import { useDiscardChangesGuard } from "@app/hooks/useDiscardChangesGuard";
import { UsePopUpState } from "@app/hooks/usePopUp";
import { PkiDocsUrls } from "@app/pages/cert-manager/pki-docs-urls";

import { AcmeFields, TAcmeDnsZone } from "./ExternalCaFields/AcmeFields";
import { AdcsFields } from "./ExternalCaFields/AdcsFields";
import { AwsAcmPublicCaFields } from "./ExternalCaFields/AwsAcmPublicCaFields";
import { AwsPcaFields } from "./ExternalCaFields/AwsPcaFields";
import { AzureAdCsFields } from "./ExternalCaFields/AzureAdCsFields";
import { ZEROSSL_MAX_DNS_ZONES } from "./ExternalCaFields/constants";
import { DigiCertFields } from "./ExternalCaFields/DigiCertFields";
import { ExternalCaDnsZonesSection } from "./ExternalCaFields/ExternalCaDnsZonesSection";
import { ExternalCaHeader } from "./ExternalCaFields/ExternalCaHeader";
import { GcpCasFields } from "./ExternalCaFields/GcpCasFields";
import { GoDaddyFields } from "./ExternalCaFields/GoDaddyFields";
import { FormData, schema } from "./ExternalCaFields/schema";
import { VenafiTppFields } from "./ExternalCaFields/VenafiTppFields";
import { ZeroSslFields } from "./ExternalCaFields/ZeroSslFields";

const UNCHANGED_CREDENTIAL_SENTINEL = "__INFISICAL_UNCHANGED__";

type TDnsZoneLink = { provider: AcmeDnsProvider; appConnectionId: string; hostedZoneId: string };

const areSameDnsZones = (savedZones: TDnsZoneLink[], submittedZones: TDnsZoneLink[]) =>
  savedZones.length === submittedZones.length &&
  savedZones.every(
    (zone, index) =>
      zone.provider === submittedZones[index].provider &&
      zone.appConnectionId === submittedZones[index].appConnectionId &&
      zone.hostedZoneId === submittedZones[index].hostedZoneId
  );

type ExternalCaConfigurationPayload =
  | {
      dnsProviderConfig: { provider: AcmeDnsProvider; hostedZoneId: string };
      directoryUrl: string;
      accountEmail: string;
      dnsAppConnectionId: string;
      eabKid?: string;
      eabHmacKey?: string;
      dnsResolver?: string;
    }
  | { azureAdcsConnectionId: string }
  | { appConnectionId: string; caName?: string }
  | { appConnectionId: string; certificateAuthorityArn: string; region: string }
  | { appConnectionId: string; caPoolName: string }
  | {
      appConnectionId: string;
      organizationId: number;
      productNameId: string;
      purpose: DigiCertCaPurpose;
      verifiedContact?: {
        firstName?: string;
        lastName?: string;
        email?: string;
        jobTitle?: string;
        telephone?: string;
      };
      dnsZones?: { provider: AcmeDnsProvider; appConnectionId: string; hostedZoneId: string }[];
    }
  | { appConnectionId: string; dnsAppConnectionId: string; hostedZoneId: string; region: string }
  | { appConnectionId: string; policyDN: string }
  | { appConnectionId: string; productType: GoDaddyProductType }
  | { appConnectionId: string; dnsZones?: TDnsZoneLink[] };

type Props = {
  popUp: UsePopUpState<["ca"]>;
  handlePopUpToggle: (popUpName: keyof UsePopUpState<["ca"]>, state?: boolean) => void;
  onComplete?: (createdCA: TUnifiedCertificateAuthority) => void | Promise<void>;
};

type ExternalCaOption = {
  type: CaType;
  name: string;
  category: string;
  description: string;
  image?: string;
  icon?: LucideIcon;
};

const EXTERNAL_CA_OPTIONS: ExternalCaOption[] = [
  {
    type: CaType.ACME,
    name: "ACME",
    category: "Protocol",
    description: "Issue certificates from any ACME directory such as Let's Encrypt or ZeroSSL.",
    icon: Lock
  },
  {
    type: CaType.ADCS,
    name: "Microsoft ADCS",
    category: "Certificates",
    description: "Issue certificates via Active Directory Certificate Services over the Gateway.",
    image: "Windows.png"
  },
  {
    type: CaType.AZURE_AD_CS,
    name: "Azure ADCS (Web Enrollment)",
    category: "Certificates",
    description: "Issue certificates via ADCS Web Enrollment over HTTPS.",
    image: "Microsoft Azure.png"
  },
  {
    type: CaType.AWS_PCA,
    name: "AWS Private CA",
    category: "AWS",
    description: "Issue certificates from AWS Private Certificate Authority.",
    image: "Amazon Web Services.png"
  },
  {
    type: CaType.AWS_ACM_PUBLIC_CA,
    name: "AWS ACM Public CA",
    category: "AWS",
    description: "Issue publicly-trusted certificates via AWS Certificate Manager.",
    image: "Amazon Web Services.png"
  },
  {
    type: CaType.GCP_CAS,
    name: "Google Cloud CA Service",
    category: "Google Cloud",
    description: "Issue certificates from a CA pool in Google Cloud Certificate Authority Service.",
    image: "Google Cloud Platform.png"
  },
  {
    type: CaType.DIGICERT,
    name: "DigiCert CertCentral",
    category: "Certificates",
    description: "Issue certificates from DigiCert CertCentral.",
    image: "DigiCert.png"
  },
  {
    type: CaType.VENAFI_TPP,
    name: "Venafi TPP",
    category: "Certificates",
    description: "Issue certificates from Venafi Trust Protection Platform.",
    image: "Venafi.png"
  },
  {
    type: CaType.GODADDY,
    name: "GoDaddy",
    category: "Certificates",
    description: "Issue certificates from GoDaddy.",
    image: "GoDaddy.png"
  },
  {
    type: CaType.ZEROSSL,
    name: "ZeroSSL",
    category: "Certificates",
    description: "Issue certificates from ZeroSSL.",
    image: "ZeroSSL.png"
  }
];

const CA_TYPE_NAME: Partial<Record<CaType, string>> = Object.fromEntries(
  EXTERNAL_CA_OPTIONS.map((option) => [option.type, option.name])
);

const CA_TYPE_MEDIA: Partial<Record<CaType, Pick<ExternalCaOption, "image" | "icon">>> =
  Object.fromEntries(
    EXTERNAL_CA_OPTIONS.map((option) => [option.type, { image: option.image, icon: option.icon }])
  );

const CaTypeCard = ({
  option,
  onClick,
  isLocked
}: {
  option: ExternalCaOption;
  onClick: () => void;
  isLocked?: boolean;
}) => {
  const Icon = option.icon;
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex cursor-pointer flex-col gap-3 rounded-md border border-border bg-card p-4 text-left transition-colors hover:border-border-strong hover:bg-surface-hover/50"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex h-9 w-9 items-center justify-center rounded-md bg-surface-hover">
          {option.image ? (
            <ProviderIcon
              icon={option.image}
              alt={`${option.name} logo`}
              className="h-6 w-6 object-contain"
            />
          ) : (
            Icon && <Icon className="h-5 w-5 text-foreground" />
          )}
        </div>
        {isLocked ? (
          <Badge variant="info">Enterprise</Badge>
        ) : (
          <span className="text-[10px] font-medium tracking-wider text-muted uppercase">
            {option.category}
          </span>
        )}
      </div>
      <div className="flex flex-col gap-1">
        <p className="text-sm font-semibold text-foreground">{option.name}</p>
        <p className="text-xs leading-relaxed text-muted">{option.description}</p>
      </div>
    </button>
  );
};

export const ExternalCaModal = ({ popUp, handlePopUpToggle, onComplete }: Props) => {
  const { currentProject } = useProject();
  const { subscription } = useSubscription();
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();

  const { data: ca, isLoading: isCaLoading } = useGetCa({
    caId: (popUp?.ca?.data as { caId: string })?.caId || "",
    type: (popUp?.ca?.data as { type: CaType })?.type || ""
  });

  const { mutateAsync: createMutateAsync } = useCreateCa();
  const { mutateAsync: updateMutateAsync } = useUpdateCa();

  const {
    control,
    handleSubmit,
    reset,
    formState: { isSubmitting, isDirty },
    watch,
    setValue,
    clearErrors
  } = useForm<FormData>({
    resolver: zodResolver(schema)
  });

  const caType = watch("type");
  const configuration = watch("configuration");
  const dnsProvider =
    caType === CaType.ACME && configuration && "dnsProviderConfig" in configuration
      ? configuration.dnsProviderConfig.provider
      : undefined;
  const directoryUrl =
    caType === CaType.ACME && configuration && "directoryUrl" in configuration
      ? configuration.directoryUrl
      : undefined;

  const editCaId = (popUp?.ca?.data as { caId?: string })?.caId;
  const isEditMode = Boolean(editCaId);

  const getSuggestedName = () => {
    const typeName = caType ? CA_TYPE_NAME[caType] : undefined;
    if (isEditMode || !typeName) return "";

    let issuer = "";
    if (configuration && "directoryUrl" in configuration) {
      try {
        const { hostname } = new URL(configuration.directoryUrl);
        if (/[a-z]/i.test(hostname) && !hostname.includes(":")) {
          const labels = hostname.split(".");
          if (labels.length > 1) labels.pop();
          if (labels.length > 1 && /^(ac|co|com|edu|gov|net|org)$/.test(labels[labels.length - 1]))
            labels.pop();
          issuer = labels[labels.length - 1];
        }
      } catch {
        issuer = "";
      }
    } else if (configuration && "caName" in configuration) {
      issuer = configuration.caName ?? "";
    } else if (configuration && "policyDN" in configuration) {
      issuer = configuration.policyDN.split("\\").filter(Boolean).pop() ?? "";
    }

    return slugify(`${typeName} ${issuer}`, { lowercase: true, decamelize: false })
      .slice(0, 64)
      .replace(/-+$/, "");
  };

  const [selectedType, setSelectedType] = useState<CaType | null>(null);
  const [search, setSearch] = useState("");

  const getInitialValuesForType = (type: CaType): FormData => {
    switch (type) {
      case CaType.AZURE_AD_CS:
        return {
          type: CaType.AZURE_AD_CS,
          name: "",
          status: CaStatus.ACTIVE,
          configuration: { azureAdcsConnection: { id: "", name: "" } }
        };
      case CaType.ADCS:
        return {
          type: CaType.ADCS,
          name: "",
          status: CaStatus.ACTIVE,
          configuration: { adcsConnection: { id: "", name: "" }, caName: "" }
        };
      case CaType.AWS_PCA:
        return {
          type: CaType.AWS_PCA,
          name: "",
          status: CaStatus.ACTIVE,
          configuration: {
            awsConnection: { id: "", name: "" },
            certificateAuthorityArn: "",
            region: ""
          }
        };
      case CaType.GCP_CAS:
        return {
          type: CaType.GCP_CAS,
          name: "",
          status: CaStatus.ACTIVE,
          configuration: { gcpConnection: { id: "", name: "" }, caPoolName: "" }
        };
      case CaType.DIGICERT:
        return {
          type: CaType.DIGICERT,
          name: "",
          status: CaStatus.ACTIVE,
          configuration: {
            digicertConnection: { id: "", name: "" },
            organizationId: 0,
            productNameId: "",
            purpose: DigiCertCaPurpose.Ssl,
            verifiedContact: undefined,
            dnsZones: []
          }
        };
      case CaType.AWS_ACM_PUBLIC_CA:
        return {
          type: CaType.AWS_ACM_PUBLIC_CA,
          name: "",
          status: CaStatus.ACTIVE,
          configuration: {
            awsConnection: { id: "", name: "" },
            dnsConnection: { id: "", name: "" },
            hostedZoneId: "",
            region: ""
          }
        };
      case CaType.VENAFI_TPP:
        return {
          type: CaType.VENAFI_TPP,
          name: "",
          status: CaStatus.ACTIVE,
          configuration: { venafiTppConnection: { id: "", name: "" }, policyDN: "" }
        };
      case CaType.GODADDY:
        return {
          type: CaType.GODADDY,
          name: "",
          status: CaStatus.ACTIVE,
          configuration: {
            godaddyConnection: { id: "", name: "" },
            productType: GoDaddyProductType.DV_SSL
          }
        };
      case CaType.ZEROSSL:
        return {
          type: CaType.ZEROSSL,
          name: "",
          status: CaStatus.ACTIVE,
          configuration: {
            zerosslConnection: { id: "", name: "" },
            dnsZones: []
          }
        };
      case CaType.ACME:
      default:
        return {
          type: CaType.ACME,
          name: "",
          status: CaStatus.ACTIVE,
          configuration: {
            dnsAppConnection: { id: "", name: "" },
            dnsProviderConfig: { provider: AcmeDnsProvider.ROUTE53, hostedZoneId: "" },
            directoryUrl: "",
            accountEmail: "",
            eabKid: "",
            eabHmacKey: "",
            dnsResolver: ""
          }
        };
    }
  };

  const isCaTypeLocked = (type: CaType) =>
    type !== CaType.ACME && !subscription.pkiEnterpriseCaIntegrations;

  const handleSelectType = (type: CaType) => {
    if (isCaTypeLocked(type)) {
      openUpgradeGate({
        intent: ExternalCertificateAuthoritiesUpgradeIntent,
        paywallKey: "cert-manager.external-ca-type"
      });
      return;
    }
    reset({ ...getInitialValuesForType(type), hasDeleteProtection: false });
    setSelectedType(type);
  };

  useEffect(() => {
    if (popUp?.ca?.isOpen && !isEditMode) {
      setSelectedType(null);
      setSearch("");
      reset(undefined);
    }
  }, [popUp?.ca?.isOpen, isEditMode, reset]);

  useEffect(() => {
    const editType = (popUp?.ca?.data as { type?: CaType })?.type;
    if (popUp?.ca?.isOpen && isEditMode && editType) {
      reset(getInitialValuesForType(editType));
    }
  }, [popUp?.ca?.isOpen, isEditMode]);

  const { data: availableRoute53Connections, isPending: isRoute53Pending } =
    useListAvailableAppConnections(AppConnection.AWS, currentProject.id, {
      enabled: caType === CaType.ACME
    });

  const { data: availableCloudflareConnections, isPending: isCloudflarePending } =
    useListAvailableAppConnections(AppConnection.Cloudflare, currentProject.id, {
      enabled: caType === CaType.ACME
    });

  const { data: availableDNSMadeEasyConnections, isPending: isDNSMadeEasyPending } =
    useListAvailableAppConnections(AppConnection.DNSMadeEasy, currentProject.id, {
      enabled: caType === CaType.ACME
    });

  const { data: availableAzureDNSConnections, isPending: isAzureDNSPending } =
    useListAvailableAppConnections(AppConnection.AzureDNS, currentProject.id, {
      enabled: caType === CaType.ACME
    });

  const { data: availablePowerDnsConnections, isPending: isPowerDnsPending } =
    useListAvailableAppConnections(AppConnection.PowerDns, currentProject.id, {
      enabled: caType === CaType.ACME
    });

  const { data: availableGcpConnections, isPending: isGcpPending } = useListAvailableAppConnections(
    AppConnection.GCP,
    currentProject.id,
    {
      enabled: caType === CaType.ACME || caType === CaType.GCP_CAS
    }
  );

  const { data: availableUltraDNSConnections, isPending: isUltraDNSPending } =
    useListAvailableAppConnections(AppConnection.UltraDNS, currentProject.id, {
      enabled: caType === CaType.ACME
    });

  const { data: availableRfc2136Connections, isPending: isRfc2136Pending } =
    useListAvailableAppConnections(AppConnection.Rfc2136, currentProject.id, {
      enabled: caType === CaType.ACME
    });

  const { data: availableAzureConnections, isPending: isAzurePending } =
    useListAvailableAppConnections(AppConnection.AzureADCS, currentProject.id, {
      enabled: caType === CaType.AZURE_AD_CS
    });

  const { data: availableAdcsConnections, isPending: isAdcsPending } =
    useListAvailableAppConnections(AppConnection.ADCS, currentProject.id, {
      enabled: caType === CaType.ADCS
    });

  const { data: availableAwsConnections, isPending: isAwsPending } = useListAvailableAppConnections(
    AppConnection.AWS,
    currentProject.id,
    {
      enabled: caType === CaType.AWS_PCA || caType === CaType.AWS_ACM_PUBLIC_CA
    }
  );

  const { data: availableDigiCertConnections, isPending: isDigiCertPending } =
    useListAvailableAppConnections(AppConnection.DigiCert, currentProject.id, {
      enabled: caType === CaType.DIGICERT
    });

  const { data: availableVenafiTppConnections, isPending: isVenafiTppPending } =
    useListAvailableAppConnections(AppConnection.VenafiTpp, currentProject.id, {
      enabled: caType === CaType.VENAFI_TPP
    });

  const { data: availableGoDaddyConnections, isPending: isGoDaddyPending } =
    useListAvailableAppConnections(AppConnection.GoDaddy, currentProject.id, {
      enabled: caType === CaType.GODADDY
    });

  const { data: availableZeroSslConnections, isPending: isZeroSslPending } =
    useListAvailableAppConnections(AppConnection.ZeroSSL, currentProject.id, {
      enabled: caType === CaType.ZEROSSL
    });

  const availableConnections: TAvailableAppConnection[] = useMemo(() => {
    if (caType === CaType.AZURE_AD_CS) {
      return availableAzureConnections || [];
    }
    if (caType === CaType.ADCS) {
      return availableAdcsConnections || [];
    }
    if (caType === CaType.AWS_PCA || caType === CaType.AWS_ACM_PUBLIC_CA) {
      return availableAwsConnections || [];
    }
    if (caType === CaType.GCP_CAS) {
      return availableGcpConnections || [];
    }
    if (caType === CaType.DIGICERT) {
      return availableDigiCertConnections || [];
    }
    if (caType === CaType.VENAFI_TPP) {
      return availableVenafiTppConnections || [];
    }
    if (caType === CaType.GODADDY) {
      return availableGoDaddyConnections || [];
    }
    if (caType === CaType.ZEROSSL) {
      return availableZeroSslConnections || [];
    }
    return [
      ...(availableRoute53Connections || []),
      ...(availableCloudflareConnections || []),
      ...(availableDNSMadeEasyConnections || []),
      ...(availableAzureDNSConnections || []),
      ...(availablePowerDnsConnections || []),
      ...(availableGcpConnections || []),
      ...(availableUltraDNSConnections || []),
      ...(availableRfc2136Connections || [])
    ];
  }, [
    caType,
    availableRoute53Connections,
    availableCloudflareConnections,
    availableDNSMadeEasyConnections,
    availableAzureDNSConnections,
    availablePowerDnsConnections,
    availableGcpConnections,
    availableUltraDNSConnections,
    availableRfc2136Connections,
    availableAzureConnections,
    availableAdcsConnections,
    availableAwsConnections,
    availableDigiCertConnections,
    availableVenafiTppConnections,
    availableGoDaddyConnections,
    availableZeroSslConnections
  ]);

  const dnsAppConnections: TAvailableAppConnection[] = useMemo(() => {
    switch (dnsProvider) {
      case AcmeDnsProvider.ROUTE53:
        return availableRoute53Connections || [];
      case AcmeDnsProvider.Cloudflare:
        return availableCloudflareConnections || [];
      case AcmeDnsProvider.DNSMadeEasy:
        return availableDNSMadeEasyConnections || [];
      case AcmeDnsProvider.AzureDNS:
        return availableAzureDNSConnections || [];
      case AcmeDnsProvider.PowerDns:
        return availablePowerDnsConnections || [];
      case AcmeDnsProvider.GcpCloudDns:
        return availableGcpConnections || [];
      case AcmeDnsProvider.UltraDNS:
        return availableUltraDNSConnections || [];
      case AcmeDnsProvider.Rfc2136:
        return availableRfc2136Connections || [];
      default:
        return [];
    }
  }, [
    dnsProvider,
    availableRoute53Connections,
    availableCloudflareConnections,
    availableDNSMadeEasyConnections,
    availableAzureDNSConnections,
    availablePowerDnsConnections,
    availableGcpConnections,
    availableUltraDNSConnections,
    availableRfc2136Connections
  ]);

  const isPending =
    ((isRoute53Pending ||
      isCloudflarePending ||
      isDNSMadeEasyPending ||
      isAzureDNSPending ||
      isPowerDnsPending ||
      isGcpPending ||
      isUltraDNSPending ||
      isRfc2136Pending) &&
      caType === CaType.ACME) ||
    (isAzurePending && caType === CaType.AZURE_AD_CS) ||
    (isAdcsPending && caType === CaType.ADCS) ||
    (isAwsPending && (caType === CaType.AWS_PCA || caType === CaType.AWS_ACM_PUBLIC_CA)) ||
    (isGcpPending && caType === CaType.GCP_CAS) ||
    (isDigiCertPending && caType === CaType.DIGICERT) ||
    (isVenafiTppPending && caType === CaType.VENAFI_TPP) ||
    (isGoDaddyPending && caType === CaType.GODADDY) ||
    (isZeroSslPending && caType === CaType.ZEROSSL);

  const dnsAppConnection =
    caType === CaType.ACME && configuration && "dnsAppConnection" in configuration
      ? configuration.dnsAppConnection
      : { id: "", name: "" };

  const { data: cloudflareZones = [], isPending: isCloudflareZonesPending } =
    useCloudflareConnectionListZones(dnsAppConnection.id, {
      enabled: dnsProvider === AcmeDnsProvider.Cloudflare && !!dnsAppConnection.id
    });

  const { data: dnsMadeEasyZones = [], isPending: isDNSMadeEasyZonesPending } =
    useDNSMadeEasyConnectionListZones(dnsAppConnection.id, {
      enabled: dnsProvider === AcmeDnsProvider.DNSMadeEasy && !!dnsAppConnection.id
    });

  const { data: azureDnsZones = [], isPending: isAzureDNSZonesPending } =
    useAzureDNSConnectionListZones(dnsAppConnection.id, {
      enabled: dnsProvider === AcmeDnsProvider.AzureDNS && !!dnsAppConnection.id
    });

  const { data: powerDnsZones = [], isPending: isPowerDnsZonesPending } =
    usePowerDnsConnectionListZones(dnsAppConnection.id, {
      enabled: dnsProvider === AcmeDnsProvider.PowerDns && !!dnsAppConnection.id
    });

  const { data: ultraDNSZones = [], isPending: isUltraDNSZonesPending } =
    useUltraDNSConnectionListZones(dnsAppConnection.id, {
      enabled: dnsProvider === AcmeDnsProvider.UltraDNS && !!dnsAppConnection.id
    });

  const zonesByDnsProvider: Partial<
    Record<AcmeDnsProvider, { zones: TAcmeDnsZone[]; isPending: boolean }>
  > = {
    [AcmeDnsProvider.Cloudflare]: { zones: cloudflareZones, isPending: isCloudflareZonesPending },
    [AcmeDnsProvider.DNSMadeEasy]: {
      zones: dnsMadeEasyZones,
      isPending: isDNSMadeEasyZonesPending
    },
    [AcmeDnsProvider.AzureDNS]: { zones: azureDnsZones, isPending: isAzureDNSZonesPending },
    [AcmeDnsProvider.PowerDns]: { zones: powerDnsZones, isPending: isPowerDnsZonesPending },
    [AcmeDnsProvider.UltraDNS]: { zones: ultraDNSZones, isPending: isUltraDNSZonesPending }
  };

  const { zones = [], isPending: isZonesPending = false } =
    (dnsProvider && zonesByDnsProvider[dnsProvider]) || {};

  const prefilledCaIdRef = useRef<string | null>(null);

  // Prefill once per open: re-running on connection list refreshes would discard unsaved edits
  useEffect(() => {
    if (!popUp?.ca?.isOpen) prefilledCaIdRef.current = null;
  }, [popUp?.ca?.isOpen]);

  useEffect(() => {
    if (
      ca &&
      !isCaLoading &&
      !isPending &&
      caType === ca.type &&
      prefilledCaIdRef.current !== ca.id
    ) {
      const prefill = (values: Parameters<typeof reset>[0]) => {
        reset(values);
        prefilledCaIdRef.current = ca.id;
      };

      if (ca.type === CaType.ACME && availableConnections?.length) {
        const selectedConnection = availableConnections?.find(
          (connection) => connection.id === ca.configuration.dnsAppConnectionId
        );

        prefill({
          type: ca.type,
          name: ca.name,
          status: ca.status,
          configuration: {
            dnsAppConnection: {
              id: ca.configuration.dnsAppConnectionId,
              name: selectedConnection?.name || ""
            },
            dnsProviderConfig: {
              provider: ca.configuration.dnsProviderConfig.provider,
              hostedZoneId: ca.configuration.dnsProviderConfig.hostedZoneId
            },
            directoryUrl: ca.configuration.directoryUrl,
            accountEmail: ca.configuration.accountEmail,
            eabKid: ca.configuration.eabKid,
            eabHmacKey: UNCHANGED_CREDENTIAL_SENTINEL,
            dnsResolver: ca.configuration.dnsResolver || ""
          }
        });
      } else if (ca.type === CaType.AZURE_AD_CS && availableConnections?.length) {
        const selectedConnection = availableConnections?.find(
          (connection) => connection.id === ca.configuration.azureAdcsConnectionId
        );

        prefill({
          type: ca.type,
          name: ca.name,
          status: ca.status,
          configuration: {
            azureAdcsConnection: {
              id: ca.configuration.azureAdcsConnectionId,
              name: selectedConnection?.name || ""
            }
          }
        });
      } else if (ca.type === CaType.ADCS && availableConnections?.length) {
        const selectedConnection = availableConnections?.find(
          (connection) => connection.id === ca.configuration.appConnectionId
        );

        prefill({
          type: ca.type,
          name: ca.name,
          status: ca.status,
          configuration: {
            adcsConnection: {
              id: ca.configuration.appConnectionId,
              name: selectedConnection?.name || ""
            },
            caName: ca.configuration.caName
          }
        });
      } else if (ca.type === CaType.AWS_PCA && availableConnections?.length) {
        const selectedConnection = availableConnections?.find(
          (connection) => connection.id === ca.configuration.appConnectionId
        );

        prefill({
          type: ca.type,
          name: ca.name,
          status: ca.status,
          configuration: {
            awsConnection: {
              id: ca.configuration.appConnectionId,
              name: selectedConnection?.name || ""
            },
            certificateAuthorityArn: ca.configuration.certificateAuthorityArn,
            region: ca.configuration.region
          }
        });
      } else if (ca.type === CaType.GCP_CAS && availableConnections?.length) {
        const selectedConnection = availableConnections?.find(
          (connection) => connection.id === ca.configuration.appConnectionId
        );

        prefill({
          type: ca.type,
          name: ca.name,
          status: ca.status,
          configuration: {
            gcpConnection: {
              id: ca.configuration.appConnectionId,
              name: selectedConnection?.name || ""
            },
            caPoolName: ca.configuration.caPoolName
          }
        });
      } else if (ca.type === CaType.DIGICERT && availableConnections?.length) {
        const selectedConnection = availableConnections?.find(
          (connection) => connection.id === ca.configuration.appConnectionId
        );

        prefill({
          type: ca.type,
          name: ca.name,
          status: ca.status,
          configuration: {
            digicertConnection: {
              id: ca.configuration.appConnectionId,
              name: selectedConnection?.name || ""
            },
            organizationId: ca.configuration.organizationId,
            productNameId: ca.configuration.productNameId,
            purpose: ca.configuration.purpose ?? DigiCertCaPurpose.Ssl,
            verifiedContact: ca.configuration.verifiedContact,
            dnsZones: (ca.configuration.dnsZones ?? []).map((zone) => ({
              provider: zone.provider,
              appConnection: { id: zone.appConnectionId, name: "" },
              hostedZoneId: zone.hostedZoneId
            }))
          }
        });
      } else if (ca.type === CaType.AWS_ACM_PUBLIC_CA && availableConnections?.length) {
        const selectedConnection = availableConnections?.find(
          (connection) => connection.id === ca.configuration.appConnectionId
        );
        const selectedDnsConnection = ca.configuration.dnsAppConnectionId
          ? availableConnections?.find(
              (connection) => connection.id === ca.configuration.dnsAppConnectionId
            )
          : undefined;

        prefill({
          type: ca.type,
          name: ca.name,
          status: ca.status,
          configuration: {
            awsConnection: {
              id: ca.configuration.appConnectionId,
              name: selectedConnection?.name || ""
            },
            dnsConnection: ca.configuration.dnsAppConnectionId
              ? {
                  id: ca.configuration.dnsAppConnectionId,
                  name: selectedDnsConnection?.name || ""
                }
              : undefined,
            hostedZoneId: ca.configuration.hostedZoneId || "",
            region: ca.configuration.region
          }
        });
      } else if (ca.type === CaType.VENAFI_TPP && availableConnections?.length) {
        const selectedConnection = availableConnections?.find(
          (connection) => connection.id === ca.configuration.appConnectionId
        );

        prefill({
          type: ca.type,
          name: ca.name,
          status: ca.status,
          configuration: {
            venafiTppConnection: {
              id: ca.configuration.appConnectionId,
              name: selectedConnection?.name || ""
            },
            policyDN: ca.configuration.policyDN
          }
        });
      } else if (ca.type === CaType.GODADDY && availableConnections?.length) {
        const selectedConnection = availableConnections?.find(
          (connection) => connection.id === ca.configuration.appConnectionId
        );

        prefill({
          type: ca.type,
          name: ca.name,
          status: ca.status,
          configuration: {
            godaddyConnection: {
              id: ca.configuration.appConnectionId,
              name: selectedConnection?.name || ""
            },
            productType: ca.configuration.productType
          }
        });
      } else if (ca.type === CaType.ZEROSSL && availableConnections?.length) {
        const selectedConnection = availableConnections?.find(
          (connection) => connection.id === ca.configuration.appConnectionId
        );

        prefill({
          type: ca.type,
          name: ca.name,
          status: ca.status,
          configuration: {
            zerosslConnection: {
              id: ca.configuration.appConnectionId,
              name: selectedConnection?.name || ""
            },
            dnsZones: (ca.configuration.dnsZones ?? []).map((zone) => ({
              provider: zone.provider,
              appConnection: { id: zone.appConnectionId, name: "" },
              hostedZoneId: zone.hostedZoneId
            }))
          }
        });
      }
    }
  }, [ca, availableConnections, reset, isCaLoading, isPending, caType]);

  const digicertConnectionId =
    caType === CaType.DIGICERT && configuration && "digicertConnection" in configuration
      ? (configuration.digicertConnection?.id ?? "")
      : "";

  const { data: digicertOrganizations = [], isPending: isDigiCertOrgsPending } =
    useDigiCertConnectionListOrganizations(digicertConnectionId, {
      enabled: caType === CaType.DIGICERT && !!digicertConnectionId
    });

  const { data: digicertProducts = [], isPending: isDigiCertProductsPending } =
    useDigiCertConnectionListProducts(digicertConnectionId, {
      enabled: caType === CaType.DIGICERT && !!digicertConnectionId
    });

  const digicertOrganizationId =
    caType === CaType.DIGICERT && configuration && "organizationId" in configuration
      ? (configuration.organizationId ?? 0)
      : 0;
  const digicertProductNameId =
    caType === CaType.DIGICERT && configuration && "productNameId" in configuration
      ? (configuration.productNameId ?? "")
      : "";
  const digicertPurpose =
    caType === CaType.DIGICERT && configuration && "purpose" in configuration
      ? (configuration.purpose ?? DigiCertCaPurpose.Ssl)
      : DigiCertCaPurpose.Ssl;

  const isCsValidationCheckable =
    caType === CaType.DIGICERT &&
    digicertPurpose === DigiCertCaPurpose.CodeSigning &&
    !!digicertConnectionId &&
    !!digicertOrganizationId &&
    !!digicertProductNameId;

  const { data: csValidation, isFetching: isCsValidationFetching } =
    useDigiCertConnectionOrgValidation(
      digicertConnectionId,
      digicertOrganizationId,
      digicertProductNameId,
      { enabled: isCsValidationCheckable }
    );

  const csOrgValidated = isCsValidationCheckable ? csValidation?.isValidated : undefined;
  const csRequiresContact = isCsValidationCheckable && csOrgValidated === false;
  const isCheckingCsValidation =
    isCsValidationCheckable && csOrgValidated === undefined && isCsValidationFetching;

  useEffect(() => {
    if (caType !== CaType.DIGICERT) return;
    setValue("configuration.csRequiresContact", csRequiresContact);
    if (!csRequiresContact) {
      setValue("configuration.verifiedContact", undefined);
    }
  }, [caType, csRequiresContact, setValue]);

  const onFormSubmit = async ({
    type,
    name,
    status,
    hasDeleteProtection,
    configuration: formConfiguration
  }: FormData) => {
    if (!currentProject?.slug) return;

    let configPayload: ExternalCaConfigurationPayload;

    if (type === CaType.ACME && "dnsAppConnection" in formConfiguration) {
      configPayload = {
        dnsProviderConfig: formConfiguration.dnsProviderConfig,
        directoryUrl: formConfiguration.directoryUrl,
        accountEmail: formConfiguration.accountEmail,
        dnsAppConnectionId: formConfiguration.dnsAppConnection.id,
        eabKid: formConfiguration.eabKid,
        eabHmacKey: formConfiguration.eabHmacKey,
        dnsResolver: formConfiguration.dnsResolver || undefined
      };
    } else if (type === CaType.AZURE_AD_CS && "azureAdcsConnection" in formConfiguration) {
      configPayload = {
        azureAdcsConnectionId: formConfiguration.azureAdcsConnection.id
      };
    } else if (type === CaType.ADCS && "adcsConnection" in formConfiguration) {
      configPayload = {
        appConnectionId: formConfiguration.adcsConnection.id,
        ...(formConfiguration.caName?.trim() ? { caName: formConfiguration.caName.trim() } : {})
      };
    } else if (type === CaType.AWS_PCA && "awsConnection" in formConfiguration) {
      configPayload = {
        appConnectionId: formConfiguration.awsConnection.id,
        certificateAuthorityArn: formConfiguration.certificateAuthorityArn,
        region: formConfiguration.region
      };
    } else if (type === CaType.GCP_CAS && "gcpConnection" in formConfiguration) {
      configPayload = {
        appConnectionId: formConfiguration.gcpConnection.id,
        caPoolName: formConfiguration.caPoolName
      };
    } else if (type === CaType.DIGICERT && "digicertConnection" in formConfiguration) {
      const purposeForPayload = formConfiguration.purpose ?? DigiCertCaPurpose.Ssl;
      const submittedDnsZones = (formConfiguration.dnsZones ?? []).map((zone) => ({
        provider: zone.provider,
        appConnectionId: zone.appConnection.id,
        hostedZoneId: zone.hostedZoneId
      }));
      const savedDnsZones = ca?.type === CaType.DIGICERT ? ca.configuration.dnsZones : undefined;
      configPayload = {
        appConnectionId: formConfiguration.digicertConnection.id,
        organizationId: formConfiguration.organizationId,
        productNameId: formConfiguration.productNameId,
        purpose: purposeForPayload,
        ...(purposeForPayload === DigiCertCaPurpose.CodeSigning &&
        formConfiguration.csRequiresContact &&
        formConfiguration.verifiedContact
          ? { verifiedContact: formConfiguration.verifiedContact }
          : {}),
        ...(purposeForPayload === DigiCertCaPurpose.Ssl &&
        !(savedDnsZones && areSameDnsZones(savedDnsZones, submittedDnsZones))
          ? { dnsZones: submittedDnsZones }
          : {})
      };
    } else if (type === CaType.AWS_ACM_PUBLIC_CA && "awsConnection" in formConfiguration) {
      configPayload = {
        appConnectionId: formConfiguration.awsConnection.id,
        dnsAppConnectionId: formConfiguration.dnsConnection.id,
        hostedZoneId: formConfiguration.hostedZoneId,
        region: formConfiguration.region
      };
    } else if (type === CaType.VENAFI_TPP && "venafiTppConnection" in formConfiguration) {
      configPayload = {
        appConnectionId: formConfiguration.venafiTppConnection.id,
        policyDN: formConfiguration.policyDN
      };
    } else if (type === CaType.GODADDY && "godaddyConnection" in formConfiguration) {
      configPayload = {
        appConnectionId: formConfiguration.godaddyConnection.id,
        productType: formConfiguration.productType
      };
    } else if (type === CaType.ZEROSSL && "zerosslConnection" in formConfiguration) {
      const submittedDnsZones = (formConfiguration.dnsZones ?? []).map((zone) => ({
        provider: zone.provider,
        appConnectionId: zone.appConnection.id,
        hostedZoneId: zone.hostedZoneId
      }));
      const savedDnsZones = ca?.type === CaType.ZEROSSL ? ca.configuration.dnsZones : undefined;
      configPayload = {
        appConnectionId: formConfiguration.zerosslConnection.id,
        ...(!(savedDnsZones && areSameDnsZones(savedDnsZones, submittedDnsZones))
          ? { dnsZones: submittedDnsZones }
          : {})
      };
    } else {
      throw new Error("Invalid certificate authority configuration");
    }

    let createdCA: TUnifiedCertificateAuthority | undefined;
    if (ca) {
      await updateMutateAsync({
        id: ca.id,
        name,
        type,
        status,
        configuration: configPayload
      } as TUpdateCertificateAuthorityDTO);
    } else {
      createdCA = await createMutateAsync({
        name,
        type,
        status,
        hasDeleteProtection: hasDeleteProtection ?? false,
        configuration: configPayload
      } as TCreateCertificateAuthorityDTO);
    }

    if (createdCA) await onComplete?.(createdCA);
    reset();
    handlePopUpToggle("ca", false);

    createNotification({
      text: `Successfully ${ca ? "updated" : "created"} CA`,
      type: "success"
    });
  };

  const showGrid = !isEditMode && !selectedType;
  const activeType = isEditMode ? ca?.type : selectedType;
  const activeTypeName = activeType ? CA_TYPE_NAME[activeType] : undefined;
  const activeTypeMedia = activeType ? CA_TYPE_MEDIA[activeType] : undefined;
  let targetLabel = "External CA";
  if (activeTypeName) {
    targetLabel = activeType === CaType.GCP_CAS ? activeTypeName : `${activeTypeName} CA`;
  }
  const headerTitle = `${isEditMode ? "Edit" : "Create"} ${targetLabel}`;

  const filteredCaOptions = EXTERNAL_CA_OPTIONS.filter((option) => {
    const query = search.trim().toLowerCase();
    if (!query) return true;
    return (
      option.name.toLowerCase().includes(query) ||
      option.category.toLowerCase().includes(query) ||
      option.description.toLowerCase().includes(query)
    );
  });

  const discardActionRef = useRef<VoidFunction>(() => {});
  const { isDiscardDialogOpen, setIsDiscardDialogOpen, requestDiscard, confirmDiscard } =
    useDiscardChangesGuard({ isDirty, onDiscard: () => discardActionRef.current() });
  const isPendingSave = isSubmitting || isCheckingCsValidation;
  const requestClose = () => {
    if (isPendingSave) return;
    discardActionRef.current = () => {
      reset();
      setSelectedType(null);
      setSearch("");
      handlePopUpToggle("ca", false);
    };
    requestDiscard();
  };

  return (
    <>
      <Sheet
        open={popUp?.ca?.isOpen}
        onOpenChange={(isOpen) => {
          if (!isOpen) requestClose();
        }}
      >
        <SheetContent size="form" isPending={isPendingSave}>
          <SheetHeader>
            {showGrid ? (
              <>
                <SheetTitle>Connect External CA</SheetTitle>
                <SheetDescription>
                  Select the third-party certificate authority to connect to. Infisical issues
                  through it rather than hosting the signing key.
                </SheetDescription>
              </>
            ) : (
              <>
                {!isEditMode && (
                  <button
                    type="button"
                    disabled={isPendingSave}
                    onClick={() => {
                      discardActionRef.current = () => {
                        reset();
                        setSelectedType(null);
                      };
                      requestDiscard();
                    }}
                    className="mb-1 flex w-fit cursor-pointer items-center gap-1 text-xs text-muted transition-colors hover:text-foreground hover:underline"
                  >
                    <ArrowLeftIcon className="size-3" />
                    Select Another CA
                  </button>
                )}
                <ExternalCaHeader
                  name={headerTitle}
                  subtitle="Define the connection and credentials used to issue certificates from this CA."
                  image={activeTypeMedia?.image}
                  icon={activeTypeMedia?.icon}
                />
              </>
            )}
          </SheetHeader>

          {/* eslint-disable-next-line no-nested-ternary */}
          {showGrid ? (
            <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-6">
              <InputGroup>
                <InputGroupAddon align="inline-start">
                  <Search />
                </InputGroupAddon>
                <InputGroupInput
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search certificate authorities..."
                />
              </InputGroup>
              <div className="grid grid-cols-2 gap-3">
                {filteredCaOptions.map((option) => (
                  <CaTypeCard
                    key={option.type}
                    option={option}
                    onClick={() => handleSelectType(option.type)}
                    isLocked={isCaTypeLocked(option.type)}
                  />
                ))}
              </div>
            </div>
          ) : isEditMode && isCaLoading ? (
            <div className="flex min-h-0 flex-1 items-center justify-center">
              <Loader2Icon className="size-8 animate-spin text-accent" />
            </div>
          ) : (
            <form onSubmit={handleSubmit(onFormSubmit)} className="flex min-h-0 flex-1 flex-col">
              <fieldset disabled={isPendingSave} className="min-h-0 flex-1 overflow-y-auto p-4">
                {ca && (
                  <Field className="mb-4">
                    <FieldLabel>CA ID</FieldLabel>
                    <Input value={ca.id} disabled />
                  </Field>
                )}
                <Controller
                  control={control}
                  defaultValue=""
                  name="name"
                  render={({ field, fieldState: { error } }) => (
                    <Field className="mb-4">
                      <FieldLabel>
                        Name <span className="text-danger">*</span>
                      </FieldLabel>
                      <Input
                        {...field}
                        placeholder="my-external-ca"
                        suggestedValue={getSuggestedName()}
                        disabled={Boolean(ca)}
                        isError={Boolean(error)}
                        autoComplete="off"
                        name="certificate-authority-name"
                      />
                      {!error && (
                        <FieldDescription>
                          Must be slug-friendly: lowercase letters, numbers, and hyphens only.
                        </FieldDescription>
                      )}
                      <FieldError errors={[error]} />
                    </Field>
                  )}
                />
                {!ca && (
                  <Controller
                    control={control}
                    name="hasDeleteProtection"
                    render={({ field: { value, onChange } }) => (
                      <Field orientation="horizontal" className="mb-4">
                        <FieldContent>
                          <FieldLabel htmlFor="external-ca-delete-protection">
                            Delete Protection
                          </FieldLabel>
                          <FieldDescription>
                            Prevents this certificate authority from being deleted until turned off.
                          </FieldDescription>
                        </FieldContent>
                        <Toggle
                          id="external-ca-delete-protection"
                          variant="project"
                          checked={value ?? false}
                          onCheckedChange={onChange}
                        />
                      </Field>
                    )}
                  />
                )}
                {caType === CaType.ACME && (
                  <AcmeFields
                    control={control}
                    isExistingCa={Boolean(ca)}
                    dnsProvider={dnsProvider}
                    directoryUrl={directoryUrl}
                    dnsAppConnection={dnsAppConnection}
                    availableConnections={dnsAppConnections}
                    isPending={isPending}
                    zones={zones}
                    isZonesPending={isZonesPending}
                    setValue={setValue}
                    onDnsSelectionChange={() => {
                      setValue("configuration.dnsProviderConfig.hostedZoneId", "", {
                        shouldDirty: true
                      });
                      // a "required" error from the previous provider is wrong for one whose zone is optional
                      clearErrors("configuration.dnsProviderConfig.hostedZoneId");
                    }}
                  />
                )}
                {caType === CaType.AZURE_AD_CS && (
                  <AzureAdCsFields
                    control={control}
                    availableConnections={availableConnections}
                    isPending={isPending}
                  />
                )}
                {caType === CaType.ADCS && (
                  <AdcsFields
                    control={control}
                    availableConnections={availableConnections}
                    isPending={isPending}
                  />
                )}
                {caType === CaType.AWS_PCA && (
                  <AwsPcaFields
                    control={control}
                    availableConnections={availableConnections}
                    isPending={isPending}
                  />
                )}
                {caType === CaType.GCP_CAS && (
                  <GcpCasFields
                    control={control}
                    availableConnections={availableConnections}
                    isPending={isPending}
                    tier={ca?.type === CaType.GCP_CAS ? ca.configuration.tier : undefined}
                  />
                )}
                {caType === CaType.DIGICERT && (
                  <DigiCertFields
                    control={control}
                    setValue={setValue}
                    configuration={configuration}
                    availableConnections={availableConnections}
                    isPending={isPending}
                    digicertConnectionId={digicertConnectionId}
                    digicertOrganizations={digicertOrganizations}
                    isDigiCertOrgsPending={isDigiCertOrgsPending}
                    digicertProducts={digicertProducts}
                    isDigiCertProductsPending={isDigiCertProductsPending}
                    csRequiresContact={csRequiresContact}
                  />
                )}
                {caType === CaType.DIGICERT &&
                  digicertPurpose === DigiCertCaPurpose.Ssl &&
                  Boolean(digicertProductNameId) && (
                    <ExternalCaDnsZonesSection control={control} setValue={setValue} />
                  )}
                {caType === CaType.AWS_ACM_PUBLIC_CA && (
                  <AwsAcmPublicCaFields
                    control={control}
                    availableConnections={availableConnections}
                    isPending={isPending}
                  />
                )}
                {caType === CaType.VENAFI_TPP && (
                  <VenafiTppFields
                    control={control}
                    availableConnections={availableConnections}
                    isPending={isPending}
                  />
                )}
                {caType === CaType.GODADDY && (
                  <GoDaddyFields
                    control={control}
                    availableConnections={availableConnections}
                    isPending={isPending}
                  />
                )}
                {caType === CaType.ZEROSSL && (
                  <>
                    <ZeroSslFields
                      control={control}
                      availableConnections={availableConnections}
                      isPending={isPending}
                    />
                    <ExternalCaDnsZonesSection
                      control={control}
                      setValue={setValue}
                      docsHref={PkiDocsUrls.ca.zerossl}
                      maxZones={ZEROSSL_MAX_DNS_ZONES}
                      description="Link DNS zones to automate CNAME domain validation for ZeroSSL orders. The temporary records are removed when the order finishes. If any domain on an order is outside these zones, the whole order waits for manual validation in ZeroSSL."
                      connectionTooltipAction="create temporary DNS CNAME validation records"
                      zoneTooltip="The DNS zone where temporary DNS CNAME validation records are written."
                      route53Tooltip="The ID of the public Route 53 hosted zone where temporary DNS CNAME validation records are written."
                      rfc2136Tooltip="The name of the zone on your DNS server where temporary DNS CNAME validation records are written."
                    />
                  </>
                )}
              </fieldset>
              <SheetFooter className="justify-end border-t">
                <Button
                  type="button"
                  variant="ghost"
                  isDisabled={isPendingSave}
                  onClick={requestClose}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="project"
                  isPending={isSubmitting || isCheckingCsValidation}
                  isDisabled={isSubmitting || isCheckingCsValidation}
                >
                  {isEditMode ? "Update" : "Create"}
                </Button>
              </SheetFooter>
            </form>
          )}
        </SheetContent>
      </Sheet>
      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard Changes?"
        description="Your certificate authority configuration changes will be lost."
      />
      {upgradeGate}
    </>
  );
};
