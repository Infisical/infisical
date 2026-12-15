import { useState } from "react";
import { PlusIcon } from "lucide-react";

import {
  CertificateAuthoritiesUpgradeIntent,
  useUpgradeGate
} from "@app/components/license/UpgradeGate";
import { createNotification } from "@app/components/notifications";
import { ProjectPermissionCan } from "@app/components/permissions";
import {
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DocumentationLinkBadge
} from "@app/components/v3";
import { ConfirmationAlertDialog } from "@app/components/v3/platform";
import {
  ProjectPermissionCertificateAuthorityActions,
  ProjectPermissionSub,
  useProject
} from "@app/context";
import {
  CaStatus,
  CaType,
  useDeleteCa,
  useGetCa,
  useGetCaQuota,
  useUpdateCa
} from "@app/hooks/api";
import { TInternalCertificateAuthority } from "@app/hooks/api/ca/types";
import { CertKeySource } from "@app/hooks/api/signers";
import { usePopUp } from "@app/hooks/usePopUp";

import { PkiDocsUrls } from "../../pki-docs-urls";
import { CaCertModal } from "./CaCertModal";
import { CaInstallCertModal } from "./CaInstallCertModal";
import { CaTable } from "./CaTable";
import { CreateCaWizard } from "./CreateCaWizard/CreateCaWizard";

export const CaSection = () => {
  const { currentProject } = useProject();
  const { mutateAsync: deleteCa } = useDeleteCa();
  const { mutateAsync: updateCa } = useUpdateCa();
  const [isCreateWizardOpen, setIsCreateWizardOpen] = useState(false);

  const { popUp, handlePopUpOpen, handlePopUpClose, handlePopUpToggle } = usePopUp([
    "caCert",
    "installCaCert",
    "deleteCa",
    "caStatus" // enable / disable
  ] as const);
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();

  const { data: caQuota } = useGetCaQuota();
  // An internal CA counts against both caps, so whichever runs out first blocks it. The message names
  // that one, since "1 of 1 internal CAs" and "1 of 1 CAs" call for different upgrades.
  const exhausted = [
    {
      key: "maxCas" as const,
      one: "certificate authority",
      many: "certificate authorities",
      ...caQuota?.certificateAuthorities
    },
    {
      key: "maxInternalCas" as const,
      one: "internal certificate authority",
      many: "internal certificate authorities",
      ...caQuota?.internalCertificateAuthorities
    }
  ].find((entry) => typeof entry.limit === "number" && (entry.used ?? 0) >= entry.limit);

  const handleCreateCa = () => {
    if (exhausted) {
      // The allowance is shared across the organization and any sub-organizations, while this table
      // shows one project, so the count is named rather than left to look like a mismatch.
      openUpgradeGate({
        intent: CertificateAuthoritiesUpgradeIntent,
        paywallKey: "cert-manager.ca"
      });
      return;
    }
    setIsCreateWizardOpen(true);
  };

  const deleteCaId = (popUp?.deleteCa?.data as { caId?: string })?.caId;
  const { data: caPendingDeleteData } = useGetCa({
    caId: deleteCaId ?? "",
    type: CaType.INTERNAL,
    options: { enabled: popUp.deleteCa.isOpen && Boolean(deleteCaId) }
  });
  const caPendingDelete = caPendingDeleteData as TInternalCertificateAuthority | undefined;
  const pendingDeleteHsmKeyLabel =
    caPendingDelete?.configuration?.keySource === CertKeySource.Hsm
      ? caPendingDelete?.configuration?.externalKeyId
      : undefined;
  const pendingDeletePostQuantumKeyId = caPendingDelete?.configuration?.postQuantumExternalKeyId;
  const pendingDeleteAwsKmsKeyArn =
    caPendingDelete?.configuration?.keySource === CertKeySource.AwsKms
      ? caPendingDelete?.configuration?.externalKeyId
      : undefined;
  const pendingDeleteHsmKeyNote = pendingDeletePostQuantumKeyId
    ? ` This CA's keys on the HSM (labels: ${pendingDeleteHsmKeyLabel} and ${pendingDeletePostQuantumKeyId}) are not removed automatically and will remain as orphaned keys.`
    : ` This CA's key on the HSM (label: ${pendingDeleteHsmKeyLabel}) is not removed automatically and will remain as an orphaned key.`;
  const pendingDeleteAwsKmsKeyNote = pendingDeletePostQuantumKeyId
    ? ` Deleting this CA also schedules its signing keys (${pendingDeleteAwsKmsKeyArn} and ${pendingDeletePostQuantumKeyId}) for deletion in AWS KMS. You can cancel those deletions in AWS KMS within 30 days.`
    : ` Deleting this CA also schedules its signing key (${pendingDeleteAwsKmsKeyArn}) for deletion in AWS KMS. You can cancel that deletion in AWS KMS within 30 days.`;

  const onRemoveCaSubmit = async (id: string) => {
    if (!currentProject?.slug) return;

    await deleteCa({ id, type: CaType.INTERNAL });

    createNotification({
      text: "Successfully deleted CA",
      type: "success"
    });

    handlePopUpClose("deleteCa");
  };

  const onUpdateCaStatus = async ({ caId, status }: { caId: string; status: CaStatus }) => {
    if (!currentProject?.slug) return;

    await updateCa({ id: caId, type: CaType.INTERNAL, status });

    createNotification({
      text: `Successfully ${status === CaStatus.ACTIVE ? "enabled" : "disabled"} CA`,
      type: "success"
    });

    handlePopUpClose("caStatus");
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          Internal Certificate Authorities
          <DocumentationLinkBadge href={PkiDocsUrls.ca.internal} />
        </CardTitle>
        <CardDescription>
          Private CAs hosted by Infisical. Use them to issue certificates directly or sign other CAs
          to build a layered setup.
        </CardDescription>
        <CardAction>
          <ProjectPermissionCan
            I={ProjectPermissionCertificateAuthorityActions.Create}
            a={ProjectPermissionSub.CertificateAuthorities}
          >
            {(isAllowed) => (
              <Button variant="project" onClick={handleCreateCa} isDisabled={!isAllowed}>
                <PlusIcon />
                Create Internal CA
              </Button>
            )}
          </ProjectPermissionCan>
        </CardAction>
      </CardHeader>
      <CardContent>
        <CaTable handlePopUpOpen={handlePopUpOpen} />
      </CardContent>
      <CreateCaWizard isOpen={isCreateWizardOpen} onOpenChange={setIsCreateWizardOpen} />
      {upgradeGate}
      <CaInstallCertModal popUp={popUp} handlePopUpToggle={handlePopUpToggle} />
      <CaCertModal popUp={popUp} handlePopUpToggle={handlePopUpToggle} />
      <ConfirmationAlertDialog
        isOpen={popUp.deleteCa.isOpen}
        title={`Are you sure you want to remove the CA ${
          (popUp?.deleteCa?.data as { dn: string })?.dn || ""
        }?`}
        description={`This action will delete other CAs and certificates below it in your CA hierarchy. CA certificate expiration alerts that target only this CA are deleted.${
          pendingDeleteHsmKeyLabel ? pendingDeleteHsmKeyNote : ""
        }${pendingDeleteAwsKmsKeyArn ? pendingDeleteAwsKmsKeyNote : ""}`}
        onOpenChange={(isOpen) => handlePopUpToggle("deleteCa", isOpen)}
        confirmKey="confirm"
        onConfirm={() => onRemoveCaSubmit((popUp?.deleteCa?.data as { caId: string })?.caId)}
      />
      <ConfirmationAlertDialog
        isOpen={popUp.caStatus.isOpen}
        title={`Are you sure you want to ${
          (popUp?.caStatus?.data as { status: string })?.status === CaStatus.ACTIVE
            ? "enable"
            : "disable"
        } the CA ${(popUp?.caStatus?.data as { dn: string })?.dn || ""}?`}
        description={
          (popUp?.caStatus?.data as { status: string })?.status === CaStatus.ACTIVE
            ? "This action will allow the CA to start issuing certificates again."
            : "This action will prevent the CA from issuing new certificates."
        }
        onOpenChange={(isOpen) => handlePopUpToggle("caStatus", isOpen)}
        confirmLabel="Confirm"
        confirmKey="confirm"
        onConfirm={() =>
          onUpdateCaStatus(popUp?.caStatus?.data as { caId: string; status: CaStatus })
        }
      />
    </Card>
  );
};
