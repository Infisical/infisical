import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { LoaderCircle } from "lucide-react";

import {
  isSignupFlowExperimentEnabled,
  SignupFlowVariant,
  useSignupFlowVariant
} from "@app/components/analytics/experiments/signupFlow/signupExperiment";
import { AuthPageLayout } from "@app/components/auth/AuthPageLayout";
import { AuthTermsNotice } from "@app/components/auth/AuthTermsNotice";
import CodeInputStep from "@app/components/auth/CodeInputStep";
import InitialSignupStep from "@app/components/auth/InitialSignupStep";
import MfaSetupPromptStep from "@app/components/auth/MfaSetupPromptStep";
import { OnboardingProgress } from "@app/components/auth/OnboardingPageLayout";
import { OnboardingStepTransition } from "@app/components/auth/OnboardingStepTransition";
import ProductSelectionStep from "@app/components/auth/ProductSelectionStep";
import SignupCompleteStep from "@app/components/auth/SignupCompleteStep";
import { resolveMfaSetupOffer } from "@app/components/auth/signupMfaSetup";
import { getSignupProduct, SignupProductType } from "@app/components/auth/signupProducts";
import {
  bindSignupTrialIntent,
  captureSignupTrialIntent,
  clearSignupTrialIntent,
  getSignupTrialProjectType
} from "@app/components/auth/signupTrialIntent";
import TeamInviteStep from "@app/components/auth/TeamInviteStep";
import UserInfoStep from "@app/components/auth/UserInfoStep";
import { createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import { envConfig } from "@app/config/env";
import { useServerConfig } from "@app/context";
import { useSelectOrganization } from "@app/hooks/api/auth/queries";
import { fetchOrganizations } from "@app/hooks/api/organization/queries";
import { Project, ProjectType } from "@app/hooks/api/projects/types";
import { useFetchServerStatus } from "@app/hooks/api/serverDetails";

import { SignupPreviewLayout } from "./components/SignupPreviewLayout";

enum SignupSection {
  Email = "email",
  VerifyCode = "verify-code",
  UserInfo = "user-info",
  ProductSelect = "product-select",
  InviteTeam = "invite-team",
  MfaSetup = "mfa-setup",
  Complete = "complete"
}

type PendingEmailVerification = {
  email: string;
  resendCooldownEndTime: number;
};

export interface SignUpPageProps {
  invite?: {
    email: string;
    organizationName?: string;
  };
}

export const SignUpPage = ({ invite }: SignUpPageProps) => {
  const isInvite = Boolean(invite);
  const signupFlowVariant = useSignupFlowVariant(!isInvite && isSignupFlowExperimentEnabled());
  const [email, setEmail] = useState(invite?.email ?? "");
  const [pendingEmailVerification, setPendingEmailVerification] =
    useState<PendingEmailVerification | null>(null);
  const [section, setSection] = useState<SignupSection>(
    isInvite ? SignupSection.UserInfo : SignupSection.Email
  );
  const [orgId, setOrgId] = useState("");
  const [offerMfaSetup, setOfferMfaSetup] = useState(false);
  const [inviteEmails, setInviteEmails] = useState<string[]>([]);
  const projectCache = useRef<Partial<Record<SignupProductType, Project>>>({});
  // An empty selection means "just exploring".
  const [selectedProducts, setSelectedProducts] = useState<SignupProductType[]>(() =>
    isInvite ? [] : getSignupTrialProjectType(captureSignupTrialIntent(window.location.search))
  );
  const [createdProjects, setCreatedProjects] = useState<
    Partial<Record<SignupProductType, Project>>
  >({});
  const navigate = useNavigate();
  const { callback_port: callbackPort } = useSearch({ from: "/_restrict-login-signup" });
  const { data: serverDetails } = useFetchServerStatus();
  const { t } = useTranslation();
  const { config } = useServerConfig();
  const { mutateAsync: selectOrganization } = useSelectOrganization();

  useEffect(() => {
    if (!isInvite && !config.allowSignUp) {
      createNotification({
        text: "Sign up is disabled"
      });
      navigate({ to: "/login" });
    }
  }, [config.allowSignUp]);

  const handleEmailComplete = (verificationEmail: string, cooldownSeconds: number) => {
    setEmail(verificationEmail);
    if (serverDetails?.emailConfigured) {
      setPendingEmailVerification({
        email: verificationEmail,
        resendCooldownEndTime: Date.now() + cooldownSeconds * 1000
      });
      setSection(SignupSection.VerifyCode);
    } else {
      setSection(SignupSection.UserInfo);
    }
  };

  const handleCodeVerified = () => {
    setPendingEmailVerification(null);
    setSection(SignupSection.UserInfo);
  };

  const handleChangeEmail = () => {
    setSection(SignupSection.Email);
  };

  const handleResumeEmailVerification = () => {
    if (!pendingEmailVerification) return;

    setEmail(pendingEmailVerification.email);
    setSection(SignupSection.VerifyCode);
  };

  const handleResendCooldownChange = (resendCooldownEndTime: number) => {
    setPendingEmailVerification((pendingVerification) =>
      pendingVerification ? { ...pendingVerification, resendCooldownEndTime } : null
    );
  };

  const handleUserInfoComplete = async (newOrgId?: string) => {
    if (newOrgId) bindSignupTrialIntent(newOrgId);
    if (isInvite) {
      clearSignupTrialIntent();
      const userOrgs = await fetchOrganizations();
      const inviteOrgId = userOrgs[0]?.id;

      if (inviteOrgId) {
        const { isMfaEnabled } = await selectOrganization({ organizationId: inviteOrgId });

        if (isMfaEnabled) {
          navigate({
            to: "/login/select-organization",
            search: { org_id: inviteOrgId }
          });
          return;
        }

        if (await resolveMfaSetupOffer(inviteOrgId)) {
          setOrgId(inviteOrgId);
          setSection(SignupSection.MfaSetup);
          return;
        }

        navigate({
          to: "/organizations/$orgId/projects",
          params: { orgId: inviteOrgId }
        });
      } else {
        navigate({ to: "/login" });
      }
      return;
    }

    if (callbackPort) {
      if (newOrgId) {
        navigate({
          to: "/login/select-organization",
          search: { org_id: newOrgId, callback_port: callbackPort }
        });
      } else {
        navigate({ to: "/organizations/onboarding", search: { callback_port: callbackPort } });
      }
      return;
    }

    if (newOrgId) {
      setOrgId(newOrgId);
    }
    // Resolved in the background: the products and invite steps give it time, and the progress
    // indicator gains the extra step once it lands.
    resolveMfaSetupOffer(newOrgId).then(setOfferMfaSetup);
    setSection(SignupSection.ProductSelect);
  };

  const finishWorkspaceSetup = () => {
    setSection(offerMfaSetup ? SignupSection.MfaSetup : SignupSection.Complete);
  };

  const handleMfaSetupComplete = () => {
    if (isInvite) {
      navigate({ to: "/organizations/$orgId/projects", params: { orgId } });
      return;
    }
    setSection(SignupSection.Complete);
  };

  const handleProductSelectComplete = (
    products: SignupProductType[],
    projects: Partial<Record<SignupProductType, Project>>
  ) => {
    setSelectedProducts(products);
    setCreatedProjects(projects);
    // The invite step needs a working email service; skip straight past it without one.
    if (serverDetails?.emailConfigured) {
      setSection(SignupSection.InviteTeam);
      return;
    }
    finishWorkspaceSetup();
  };

  const renderView = () => {
    switch (section) {
      case SignupSection.Email:
        return (
          <InitialSignupStep
            email={email}
            setEmail={setEmail}
            incrementStep={handleEmailComplete}
            pendingVerificationEmail={pendingEmailVerification?.email}
            onResumeVerification={handleResumeEmailVerification}
            callbackPort={callbackPort}
          />
        );
      case SignupSection.VerifyCode:
        return (
          <CodeInputStep
            email={email}
            onComplete={handleCodeVerified}
            onChangeEmail={handleChangeEmail}
            resendCooldownEndTime={pendingEmailVerification?.resendCooldownEndTime ?? 0}
            onResendCooldownChange={handleResendCooldownChange}
          />
        );
      case SignupSection.UserInfo:
        return (
          <UserInfoStep
            onComplete={handleUserInfoComplete}
            email={email}
            isInvite={isInvite}
            inviteOrganizationName={invite?.organizationName}
          />
        );
      case SignupSection.ProductSelect:
        return (
          <ProductSelectionStep
            onComplete={handleProductSelectComplete}
            initialProducts={selectedProducts}
            projectCache={projectCache}
          />
        );
      case SignupSection.InviteTeam:
        return (
          <TeamInviteStep
            emails={inviteEmails}
            onEmailsChange={setInviteEmails}
            onBack={() => setSection(SignupSection.ProductSelect)}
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
      case SignupSection.MfaSetup:
        return (
          <MfaSetupPromptStep
            orgId={orgId || (localStorage.getItem("orgData.id") ?? "")}
            entry={isInvite ? "joined-org" : "org-created"}
            onComplete={handleMfaSetupComplete}
          />
        );
      case SignupSection.Complete:
        return (
          <SignupCompleteStep
            orgId={orgId || (localStorage.getItem("orgData.id") ?? "")}
            products={selectedProducts}
            projects={createdProjects}
          />
        );
      default:
        return null;
    }
  };

  const renderBottomContent = () => {
    if (section === SignupSection.Email) {
      return <AuthTermsNotice showCaptchaNotice={Boolean(envConfig.CAPTCHA_SITE_KEY)} />;
    }

    if (section === SignupSection.VerifyCode) {
      return (
        <div className="flex items-center justify-center gap-1.5 text-sm">
          <span className="text-label">Already have an account?</span>
          <Link
            to="/login"
            search={{ callback_port: callbackPort }}
            className="text-foreground/95 underline decoration-project/60 underline-offset-2 transition-colors duration-200 hover:decoration-project"
          >
            Log in
          </Link>
        </div>
      );
    }

    return undefined;
  };

  const isWorkspaceSetup =
    section === SignupSection.ProductSelect ||
    section === SignupSection.InviteTeam ||
    section === SignupSection.MfaSetup ||
    section === SignupSection.Complete;

  const postAuthSteps = [
    SignupSection.ProductSelect,
    ...(serverDetails?.emailConfigured ? [SignupSection.InviteTeam] : []),
    ...(offerMfaSetup ? [SignupSection.MfaSetup] : []),
    SignupSection.Complete
  ];
  const stepIndicator =
    !isInvite && isWorkspaceSetup ? (
      <OnboardingProgress
        currentStep={postAuthSteps.indexOf(section) + 1}
        totalSteps={postAuthSteps.length}
      />
    ) : undefined;

  const pageContent = (
    <>
      <PageTitle title={t("signup.title")} />
      <link rel="icon" href="/infisical.ico" />
      <meta property="og:image" content="/images/message.png" />
      <meta property="og:title" content={t("signup.og-title") as string} />
      <meta name="og:description" content={t("signup.og-description") as string} />
      <OnboardingStepTransition step={section}>
        {section === SignupSection.VerifyCode ||
        section === SignupSection.UserInfo ||
        section === SignupSection.ProductSelect ||
        section === SignupSection.MfaSetup ||
        section === SignupSection.Complete ? (
          <div className="w-full">{renderView()}</div>
        ) : (
          <form className="w-full" onSubmit={(e) => e.preventDefault()}>
            {renderView()}
          </form>
        )}
      </OnboardingStepTransition>
    </>
  );

  if (!signupFlowVariant) {
    return (
      <>
        <PageTitle title={t("signup.title")} />
        <div className="flex min-h-dvh items-center justify-center bg-page" role="status">
          <div className="flex flex-col items-center gap-3 text-sm text-label">
            <LoaderCircle className="size-5 animate-spin text-project motion-reduce:animate-none" />
            <span>Preparing sign up</span>
          </div>
        </div>
      </>
    );
  }

  if (
    !isInvite &&
    section === SignupSection.Email &&
    signupFlowVariant === SignupFlowVariant.DashboardPreview
  ) {
    return (
      <SignupPreviewLayout bottomContent={renderBottomContent()} headerAction={stepIndicator}>
        {pageContent}
      </SignupPreviewLayout>
    );
  }

  return (
    <AuthPageLayout
      showFooter={false}
      bottomContent={renderBottomContent()}
      headerAction={stepIndicator}
      variant={isWorkspaceSetup ? "focused" : "split"}
      contentClassName={isWorkspaceSetup ? "max-w-3xl" : undefined}
    >
      {pageContent}
    </AuthPageLayout>
  );
};
