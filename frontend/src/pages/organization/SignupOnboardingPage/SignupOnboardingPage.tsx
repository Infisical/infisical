import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useSearch } from "@tanstack/react-router";

import { AuthPageLayout } from "@app/components/auth/AuthPageLayout";
import { AuthTermsNotice } from "@app/components/auth/AuthTermsNotice";
import MfaSetupPromptStep from "@app/components/auth/MfaSetupPromptStep";
import { OnboardingProgress } from "@app/components/auth/OnboardingPageLayout";
import { OnboardingStepTransition } from "@app/components/auth/OnboardingStepTransition";
import OrgNameStep from "@app/components/auth/OrgNameStep";
import ProductSelectionStep from "@app/components/auth/ProductSelectionStep";
import SignupCompleteStep from "@app/components/auth/SignupCompleteStep";
import { resolveMfaSetupOffer } from "@app/components/auth/signupMfaSetup";
import { getSignupProduct, SignupProductType } from "@app/components/auth/signupProducts";
import {
  bindSignupTrialIntent,
  getSignupTrialIntent,
  getSignupTrialProjectType
} from "@app/components/auth/signupTrialIntent";
import TeamInviteStep from "@app/components/auth/TeamInviteStep";
import { PageTitle } from "@app/components/PageTitle";
import { PageLoader } from "@app/components/v3";
import { useSelectOrganization } from "@app/hooks/api/auth/queries";
import { fetchOrganizations } from "@app/hooks/api/organization/queries";
import { Project, ProjectType } from "@app/hooks/api/projects/types";
import { useFetchServerStatus } from "@app/hooks/api/serverDetails";
import { analytics } from "@app/lib/analytics";

enum OnboardingSection {
  Loading = "loading",
  OrgName = "org-name",
  ProductSelect = "product-select",
  InviteTeam = "invite-team",
  MfaSetup = "mfa-setup",
  Complete = "complete"
}

/**
 * Org setup for freshly signed-up people who have no organization yet: provider-verified
 * OAuth signups (which bypass /signup/sso) and code-verified SSO signups both land here.
 */
export const SignupOnboardingPage = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { callback_port: callbackPort } = useSearch({
    from: "/_authenticate/organizations/onboarding"
  });
  const { data: serverDetails } = useFetchServerStatus();
  const { mutateAsync: selectOrganization } = useSelectOrganization();

  const [section, setSection] = useState<OnboardingSection>(OnboardingSection.Loading);
  const [orgId, setOrgId] = useState("");
  const [offerMfaSetup, setOfferMfaSetup] = useState(false);
  const [inviteEmails, setInviteEmails] = useState<string[]>([]);
  const projectCache = useRef<Partial<Record<SignupProductType, Project>>>({});
  // An empty selection means "just exploring".
  const [selectedProducts, setSelectedProducts] = useState<SignupProductType[]>(() =>
    getSignupTrialProjectType(getSignupTrialIntent())
  );
  const [createdProjects, setCreatedProjects] = useState<
    Partial<Record<SignupProductType, Project>>
  >({});

  const handOffToCli = (targetOrgId: string) =>
    navigate({
      to: "/login/select-organization",
      search: { org_id: targetOrgId, callback_port: callbackPort }
    });

  // Guards against React strict-mode's double-invoke re-running the entry check.
  const hasRun = useRef(false);

  useEffect(() => {
    if (hasRun.current) return;
    hasRun.current = true;

    // A refresh mid-flow can arrive with the org already created; resume at product
    // selection instead of prompting for (and creating) a second org.
    const resolveEntrySection = async () => {
      try {
        const orgs = await fetchOrganizations();
        if (orgs.length === 0) {
          setSection(OnboardingSection.OrgName);
          return;
        }

        const existingOrgId = orgs[0].id;
        bindSignupTrialIntent(existingOrgId);
        if (callbackPort) {
          handOffToCli(existingOrgId);
          return;
        }

        const { isMfaEnabled } = await selectOrganization({ organizationId: existingOrgId });
        if (isMfaEnabled) {
          navigate({
            to: "/login/select-organization",
            search: { org_id: existingOrgId }
          });
          return;
        }
        localStorage.setItem("orgData.id", existingOrgId);
        setOrgId(existingOrgId);
        resolveMfaSetupOffer(existingOrgId).then(setOfferMfaSetup);
        setSection(OnboardingSection.ProductSelect);
      } catch {
        navigate({ to: "/login/select-organization" });
      }
    };

    resolveEntrySection();
  }, [selectOrganization, navigate]);

  const handleOrgNameComplete = (newOrgId: string) => {
    bindSignupTrialIntent(newOrgId);
    if (callbackPort) {
      handOffToCli(newOrgId);
      return;
    }

    setOrgId(newOrgId);
    resolveMfaSetupOffer(newOrgId).then(setOfferMfaSetup);
    setSection(OnboardingSection.ProductSelect);
  };

  const finishWorkspaceSetup = () => {
    setSection(offerMfaSetup ? OnboardingSection.MfaSetup : OnboardingSection.Complete);
  };

  const handleProductSelectComplete = (
    products: SignupProductType[],
    projects: Partial<Record<SignupProductType, Project>>
  ) => {
    setSelectedProducts(products);
    setCreatedProjects(projects);
    // The invite step needs a working email service; skip straight past it without one.
    if (serverDetails?.emailConfigured) {
      setSection(OnboardingSection.InviteTeam);
      return;
    }
    finishWorkspaceSetup();
  };

  const renderView = () => {
    switch (section) {
      case OnboardingSection.OrgName:
        return <OrgNameStep onComplete={handleOrgNameComplete} callbackPort={callbackPort} />;
      case OnboardingSection.ProductSelect:
        return (
          <ProductSelectionStep
            onComplete={handleProductSelectComplete}
            initialProducts={selectedProducts}
            projectCache={projectCache}
          />
        );
      case OnboardingSection.InviteTeam:
        return (
          <TeamInviteStep
            emails={inviteEmails}
            onEmailsChange={setInviteEmails}
            onBack={() => setSection(OnboardingSection.ProductSelect)}
            productName={
              selectedProducts.length === 1
                ? getSignupProduct(selectedProducts[0])?.name
                : undefined
            }
            projectIds={Object.values(createdProjects).flatMap((project) =>
              project ? [project.id] : []
            )}
            grantPamAccess={selectedProducts.includes(ProjectType.PAM)}
            onComplete={finishWorkspaceSetup}
          />
        );
      case OnboardingSection.MfaSetup:
        return (
          <MfaSetupPromptStep
            orgId={orgId}
            entry="org-created"
            onComplete={() => setSection(OnboardingSection.Complete)}
          />
        );
      case OnboardingSection.Complete:
        return (
          <SignupCompleteStep
            orgId={orgId}
            products={selectedProducts}
            projects={createdProjects}
          />
        );
      default:
        return <PageLoader text="Loading your account..." />;
    }
  };

  const isWorkspaceSetup =
    section === OnboardingSection.ProductSelect ||
    section === OnboardingSection.InviteTeam ||
    section === OnboardingSection.MfaSetup ||
    section === OnboardingSection.Complete;

  const postAuthSteps = [
    OnboardingSection.ProductSelect,
    ...(serverDetails?.emailConfigured ? [OnboardingSection.InviteTeam] : []),
    ...(offerMfaSetup ? [OnboardingSection.MfaSetup] : []),
    OnboardingSection.Complete
  ];
  const stepIndicator = isWorkspaceSetup ? (
    <OnboardingProgress
      currentStep={postAuthSteps.indexOf(section) + 1}
      totalSteps={postAuthSteps.length}
    />
  ) : undefined;

  return (
    <AuthPageLayout
      showFooter={false}
      headerAction={stepIndicator}
      variant={isWorkspaceSetup ? "focused" : "split"}
      contentClassName={isWorkspaceSetup ? "max-w-3xl" : undefined}
      bottomContent={section === OnboardingSection.OrgName ? <AuthTermsNotice /> : undefined}
      onDocumentationClick={analytics.captureOnboardingDocumentationClicked}
    >
      <PageTitle title={t("page-titles.organization-setup")} />
      <link rel="icon" href="/infisical.ico" />
      <OnboardingStepTransition step={section}>{renderView()}</OnboardingStepTransition>
    </AuthPageLayout>
  );
};
