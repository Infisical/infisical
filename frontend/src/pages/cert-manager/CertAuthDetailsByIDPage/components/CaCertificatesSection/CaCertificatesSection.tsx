import { ReactNode } from "react";
import { ArrowDownToLineIcon, RefreshCcwIcon } from "lucide-react";

import {
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import {
  CaRenewalStatus,
  CaSigningConfigType,
  CaStatus,
  CaType,
  InternalCaType,
  useGetCa,
  useGetCaAutoRenewal,
  useGetCaSigningConfig
} from "@app/hooks/api";
import { TInternalCertificateAuthority } from "@app/hooks/api/ca/types";
import { PkiResourceType } from "@app/hooks/api/pkiResourceAccess/types";
import { UsePopUpState } from "@app/hooks/usePopUp";

import { usePkiDetailGates } from "../../../components/PkiResourceAccess";
import { CaCertificatesTable } from "./CaCertificatesTable";

type Props = {
  caId: string;
  caName: string;
  handlePopUpOpen: (
    popUpName: keyof UsePopUpState<["renewCa", "installCaCert", "generateRootCaCert"]>,
    data?: object
  ) => void;
};

const EXTERNAL_CA_TYPES_WITH_RENEWAL = new Set([
  CaSigningConfigType.VENAFI,
  CaSigningConfigType.AZURE_ADCS
]);

export const CaCertificatesSection = ({ caId, caName, handlePopUpOpen }: Props) => {
  const { data } = useGetCa({
    caId,
    type: CaType.INTERNAL
  });

  const ca = data as TInternalCertificateAuthority;

  const { data: signingConfig } = useGetCaSigningConfig(caId);
  const { data: autoRenewal } = useGetCaAutoRenewal(caId, {
    enabled: Boolean(caId)
  });

  const { editReason } = usePkiDetailGates(PkiResourceType.CertificateAuthority, caId);

  const isVenafiPending = autoRenewal?.lastRenewalStatus === CaRenewalStatus.PENDING;

  const installPendingReason = isVenafiPending
    ? "Certificate installation is in progress"
    : undefined;

  const renderGatedButton = ({
    blockedReason,
    onClick,
    children
  }: {
    blockedReason?: string;
    onClick: () => void;
    children: ReactNode;
  }) => (
    <Tooltip open={blockedReason ? undefined : false}>
      <TooltipTrigger asChild>
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
        <span tabIndex={blockedReason ? 0 : undefined}>
          <Button isDisabled={Boolean(blockedReason)} variant="project" size="xs" onClick={onClick}>
            {children}
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent>{blockedReason}</TooltipContent>
    </Tooltip>
  );

  const renderActionButton = () => {
    if (!ca) return null;

    if (ca.status === CaStatus.ACTIVE) {
      return renderGatedButton({
        blockedReason: editReason ?? installPendingReason,
        onClick: () => {
          // Manual external CAs show the install modal with CSR for manual renewal
          if (
            ca.configuration.type === InternalCaType.INTERMEDIATE &&
            !ca.configuration.parentCaId &&
            !EXTERNAL_CA_TYPES_WITH_RENEWAL.has(signingConfig?.type as CaSigningConfigType)
          ) {
            handlePopUpOpen("installCaCert", {
              caId: ca.id,
              isParentCaExternal: true
            });
            return;
          }

          handlePopUpOpen("renewCa", {
            caId: ca.id
          });
        },
        children: (
          <>
            <RefreshCcwIcon />
            Renew CA
          </>
        )
      });
    }

    if (ca.status === CaStatus.PENDING_CERTIFICATE) {
      if (ca.configuration.type === InternalCaType.ROOT) {
        return renderGatedButton({
          blockedReason: editReason,
          onClick: () => handlePopUpOpen("generateRootCaCert", { caId: ca.id }),
          children: "Generate Certificate"
        });
      }
      return renderGatedButton({
        blockedReason: editReason ?? installPendingReason,
        onClick: () => handlePopUpOpen("installCaCert", { caId: ca.id }),
        children: (
          <>
            <ArrowDownToLineIcon />
            Install CA Certificate
          </>
        )
      });
    }

    return null;
  };

  return (
    <Card className="w-full">
      <CardHeader className="border-b">
        <CardTitle>CA Certificates</CardTitle>
        <CardDescription>Issued and active certificates</CardDescription>
        <CardAction>{renderActionButton()}</CardAction>
      </CardHeader>
      <CardContent>
        <CaCertificatesTable caId={caId} caName={caName} />
      </CardContent>
    </Card>
  );
};
