import { useState } from "react";
import { subject } from "@casl/ability";
import { faChevronLeft } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";

import { createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import { ProjectPermissionCan } from "@app/components/permissions";
import { PageHeader } from "@app/components/v3";
import { ConfirmationAlertDialog } from "@app/components/v3/platform";
import { ROUTE_PATHS } from "@app/const/routes";
import { useOrganization } from "@app/context";
import {
  ProjectPermissionCertificatePolicyActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  useDeleteCertificatePolicy,
  useGetCertificatePolicyById
} from "@app/hooks/api/certificatePolicies";
import { useGetCertificateProfileById } from "@app/hooks/api/certificateProfiles";
import { PkiResourceType } from "@app/hooks/api/pkiResourceAccess/types";
import { ProjectType } from "@app/hooks/api/projects/types";

import { PkiResourceAccessCard } from "../components/PkiResourceAccess";
import { CreatePolicyModal } from "../PoliciesPage/components/CertificatePoliciesTab/CreatePolicyModal";
import {
  PolicyAlgorithmsSection,
  PolicyCustomExtensionsSection,
  PolicyDetailsSection,
  PolicyKeyUsagesSection,
  PolicyNoRulesSection,
  PolicySansRulesSection,
  PolicySubjectRulesSection,
  PolicyValiditySection,
  PolicyWildcardsSection
} from "./components";

const Page = () => {
  const { currentOrg } = useOrganization();
  const navigate = useNavigate();
  const params = useParams({
    from: ROUTE_PATHS.CertManager.CertificatePolicyDetailsByIDPage.id
  });
  const { policyId } = params as { policyId: string };
  const search = useSearch({
    from: ROUTE_PATHS.CertManager.CertificatePolicyDetailsByIDPage.id
  }) as {
    from?: "settings" | "profile";
    profileId?: string;
    profileFrom?: "settings" | "application";
    profileApplicationName?: string;
  };

  const { data: policy } = useGetCertificatePolicyById({ policyId });
  const { mutateAsync: deletePolicy } = useDeleteCertificatePolicy();

  const cameFromProfile = search.from === "profile" && Boolean(search.profileId);

  const { data: sourceProfile } = useGetCertificateProfileById({
    profileId: cameFromProfile && search.profileId ? search.profileId : ""
  });

  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);

  const hasAnyEnforcement = Boolean(
    policy?.subject ||
    policy?.sans ||
    policy?.keyUsages ||
    policy?.extendedKeyUsages ||
    policy?.algorithms?.signature?.length ||
    policy?.algorithms?.keyAlgorithm?.length ||
    policy?.validity?.max ||
    policy?.basicConstraints?.isCA ||
    policy?.allowWildcardCertificates === false ||
    policy?.customExtensions
  );

  const handleDeleteConfirm = async () => {
    if (!policy) return;

    try {
      await deletePolicy({ policyId: policy.id });

      createNotification({
        text: `Certificate policy "${policy.name}" deleted successfully`,
        type: "success"
      });

      setIsDeleteModalOpen(false);
      navigate({
        to: "/organizations/$orgId/cert-manager/certificate-policies",
        params: {
          orgId: currentOrg.id
        }
      });
    } catch (error) {
      createNotification({
        text: `Failed to delete certificate policy: ${(error as Error)?.message || "Unknown error"}`,
        type: "error"
      });
    }
  };

  return (
    <div className="mx-auto flex flex-col justify-between bg-page text-foreground-inverse">
      {policy && (
        <ProjectPermissionCan
          renderGuardBanner
          I={ProjectPermissionCertificatePolicyActions.Read}
          a={subject(ProjectPermissionSub.CertificatePolicies, { name: policy.name })}
        >
          {(isAllowed) =>
            isAllowed ? (
              <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col">
                <PageHeader
                  backLink={
                    cameFromProfile && search.profileId ? (
                      <Link
                        to="/organizations/$orgId/cert-manager/certificate-profiles/$profileId"
                        params={{
                          orgId: currentOrg.id,
                          profileId: search.profileId
                        }}
                        search={{
                          from: search.profileFrom,
                          applicationName: search.profileApplicationName
                        }}
                      >
                        <FontAwesomeIcon icon={faChevronLeft} />
                        {sourceProfile?.slug || "Certificate Profile"}
                      </Link>
                    ) : (
                      <Link
                        to="/organizations/$orgId/cert-manager/certificate-policies"
                        params={{
                          orgId: currentOrg.id
                        }}
                      >
                        <FontAwesomeIcon icon={faChevronLeft} />
                        Certificate Policies
                      </Link>
                    )
                  }
                  scope={ProjectType.CertificateManager}
                  description="Manage certificate policy"
                  title={policy.name}
                />
                <div className="flex flex-col gap-5 lg:flex-row">
                  <div className="flex w-full flex-col gap-y-5 lg:max-w-[24rem]">
                    <PolicyDetailsSection
                      policy={policy}
                      onEdit={() => setIsEditModalOpen(true)}
                      onDelete={() => setIsDeleteModalOpen(true)}
                    />
                    <PkiResourceAccessCard
                      resourceType={PkiResourceType.CertificatePolicy}
                      resourceId={policy.id}
                      resourceName={policy.name}
                    />
                  </div>
                  <div className="flex flex-1 flex-col gap-y-5">
                    {hasAnyEnforcement ? (
                      <>
                        <PolicyValiditySection policy={policy} />
                        <PolicyWildcardsSection policy={policy} />
                        <PolicySubjectRulesSection policy={policy} />
                        <PolicySansRulesSection policy={policy} />
                        <PolicyKeyUsagesSection policy={policy} />
                        <PolicyAlgorithmsSection policy={policy} />
                        <PolicyCustomExtensionsSection policy={policy} />
                      </>
                    ) : (
                      <PolicyNoRulesSection />
                    )}
                  </div>
                </div>

                <CreatePolicyModal
                  isOpen={isEditModalOpen}
                  onClose={() => setIsEditModalOpen(false)}
                  policy={policy}
                  mode="edit"
                />

                <ConfirmationAlertDialog
                  isOpen={isDeleteModalOpen}
                  title={`Delete Certificate Policy ${policy.name}?`}
                  description="This action is irreversible."
                  onOpenChange={(isOpen) => setIsDeleteModalOpen(isOpen)}
                  confirmKey={policy.name}
                  onConfirm={handleDeleteConfirm}
                />
              </div>
            ) : null
          }
        </ProjectPermissionCan>
      )}
    </div>
  );
};

export const CertificatePolicyDetailsByIDPage = () => {
  return (
    <>
      <PageTitle title="Certificate Policy" />
      <link rel="icon" href="/infisical.ico" />
      <Page />
    </>
  );
};
