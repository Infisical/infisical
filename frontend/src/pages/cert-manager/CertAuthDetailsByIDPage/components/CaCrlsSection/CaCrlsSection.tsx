import { useState } from "react";
import { RefreshCwIcon } from "lucide-react";

import {
  CertificateRevocationListsUpgradeIntent,
  useUpgradeGate
} from "@app/components/license/UpgradeGate";
import { createNotification } from "@app/components/notifications";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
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
import { useSubscription } from "@app/context";
import { CaStatus, CaType, useGetCa, useGetCaCrls, useRegenerateCaCrl } from "@app/hooks/api";
import { TInternalCertificateAuthority } from "@app/hooks/api/ca/types";
import { PkiResourceType } from "@app/hooks/api/pkiResourceAccess/types";

import { usePkiDetailGates } from "../../../components/PkiResourceAccess";
import { CaCrlsTable } from "./CaCrlsTable";

type Props = {
  caId: string;
};

export const CaCrlsSection = ({ caId }: Props) => {
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);
  const { subscription } = useSubscription();
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  const { data } = useGetCa({ caId, type: CaType.INTERNAL });
  const ca = data as TInternalCertificateAuthority | undefined;
  const { data: caCrls } = useGetCaCrls(caId);
  const regenerateCaCrl = useRegenerateCaCrl();
  const { editReason } = usePkiDetailGates(PkiResourceType.CertificateAuthority, caId);

  if (!ca) return null;

  const caNotAfter = ca.configuration.notAfter;
  let regenerateBlockedReason: string | undefined;
  if (editReason) {
    regenerateBlockedReason = editReason;
  } else if (ca.status === CaStatus.PENDING_CERTIFICATE) {
    regenerateBlockedReason = "This CA has no certificate yet. Add one before regenerating the CRL";
  } else if (caNotAfter && new Date(caNotAfter) <= new Date()) {
    regenerateBlockedReason = "Renew this expired CA to regenerate the CRL";
  }

  const handleRegenerateClick = () => {
    if (!subscription.caCrl) {
      openUpgradeGate({
        intent: {
          ...CertificateRevocationListsUpgradeIntent,
          upgradeLabel: "Unlock CRL Regeneration",
          title: "Regenerate CRL",
          description:
            "Regenerating a CRL on demand is included with the Enterprise plan. Review the plan to continue."
        },
        paywallKey: "cert-manager.ca-crl-regenerate"
      });
      return;
    }
    setIsConfirmOpen(true);
  };

  const handleConfirm = () =>
    regenerateCaCrl.mutate(
      { caId },
      {
        onSuccess: () => {
          createNotification({ text: "CRL regenerated", type: "success" });
          setIsConfirmOpen(false);
        }
      }
    );

  return (
    <>
      <Card className="w-full">
        <CardHeader className="border-b">
          <CardTitle>CA Certificate Revocation Lists (CRLs)</CardTitle>
          <CardDescription>Each CRL is regenerated automatically before it expires</CardDescription>
          {Boolean(caCrls?.length) && (
            <CardAction>
              <Tooltip open={regenerateBlockedReason ? undefined : false}>
                <TooltipTrigger asChild>
                  {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
                  <span tabIndex={regenerateBlockedReason ? 0 : undefined}>
                    <Button
                      variant="outline"
                      size="xs"
                      isDisabled={Boolean(regenerateBlockedReason)}
                      onClick={handleRegenerateClick}
                    >
                      <RefreshCwIcon />
                      Regenerate CRL
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent side="left">{regenerateBlockedReason}</TooltipContent>
              </Tooltip>
            </CardAction>
          )}
        </CardHeader>
        <CardContent>
          <CaCrlsTable caId={caId} caName={ca.name} />
        </CardContent>
      </Card>

      <AlertDialog
        open={isConfirmOpen}
        isPending={regenerateCaCrl.isPending}
        onOpenChange={setIsConfirmOpen}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Regenerate CRL</AlertDialogTitle>
            <AlertDialogDescription>
              A new CRL with the current list of revoked certificates replaces the one at the same
              URL.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              variant="project"
              size="sm"
              isPending={regenerateCaCrl.isPending}
              onClick={handleConfirm}
            >
              Regenerate CRL
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {upgradeGate}
    </>
  );
};
