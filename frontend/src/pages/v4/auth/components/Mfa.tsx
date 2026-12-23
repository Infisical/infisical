import { useEffect, useRef, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { AnimatedCollapse } from "@infisical/cipher/ui/animated-collapse";
import { Button } from "@infisical/cipher/ui/button";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { toast } from "@infisical/cipher/ui/sonner";
import { Text } from "@infisical/cipher/ui/text";
import { startAuthentication } from "@simplewebauthn/browser";
import { useNavigate } from "@tanstack/react-router";
import axios from "axios";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";

import { waitForMinimumAuthVerificationLoading } from "@app/components/auth/authTiming";
import { MFA_METHOD_ICONS, MFA_METHOD_LABELS } from "@app/components/mfa/setup/types";
import SecurityClient from "@app/components/utilities/SecurityClient";
import { isInfisicalCloud } from "@app/helpers/platform";
import { useActivateMfa, useLogoutUser, useSendMfaToken } from "@app/hooks/api";
import { getMfaMethods, verifyMfaToken, verifyRecoveryCode } from "@app/hooks/api/auth/queries";
import { MfaMethod } from "@app/hooks/api/auth/types";
import { getMfaTempToken } from "@app/hooks/api/reactQuery";
import { fetchUserDetails } from "@app/hooks/api/users/queries";
import { useGenerateAuthenticationOptions, useVerifyAuthentication } from "@app/hooks/api/webauthn";

import { v4Path } from "../../links";
import { AuthPage } from "./AuthPage";
import { CodeForm } from "./CodeForm";
import { MfaEnrollment } from "./MfaEnrollment";
import { RecoveryCodes } from "./RecoveryCodes";

import styles from "../auth.module.css";

const MAX_MFA_ATTEMPTS = 5;
const CLIENT_RESEND_DELAY_SECONDS = 20;

const isMfaTokenExpiredError = (error: unknown) =>
  axios.isAxiosError(error) &&
  error.response?.status === 403 &&
  error.response?.data?.error === "TokenError";

type Props = {
  successCallback: (options?: { needsFactorSetup?: boolean }) => void | Promise<void>;
  closeMfa?: () => void;
  email: string;
  method: MfaMethod;
  onChangeAccount?: () => void | Promise<void>;
  onSessionExpired?: () => void | Promise<void>;
  preview?: "code" | "recovery" | "passkey" | "codes";
};

const PREVIEW_RECOVERY_CODES = [
  "7k2m9qxa",
  "p4w8z1rd",
  "c6n3t7ve",
  "h9j2b5ly",
  "x3f8q6ms",
  "r1d7k4wu",
  "g5v2n8ze",
  "t8c4p1jo",
  "m2y6h9fb",
  "w7s3e5ik"
];

const PREVIEW_USABLE_METHODS = [MfaMethod.TOTP, MfaMethod.EMAIL, MfaMethod.WEBAUTHN];

export const Mfa = ({
  successCallback,
  closeMfa,
  email,
  method,
  onChangeAccount,
  onSessionExpired,
  preview
}: Props) => {
  const navigate = useNavigate();
  const [mfaCode, setMfaCode] = useState("");
  const [showRecoveryCodeInput, setShowRecoveryCodeInput] = useState(preview === "recovery");
  const [activeMethod, setActiveMethod] = useState<MfaMethod>(method);
  const [usableMethods, setUsableMethods] = useState<MfaMethod[]>(
    preview ? PREVIEW_USABLE_METHODS : [method]
  );
  const [enrollableMethods, setEnrollableMethods] = useState<MfaMethod[]>([]);
  const [showMoreOptions, setShowMoreOptions] = useState(false);
  const hasSentEmailCodeRef = useRef(method === MfaMethod.EMAIL);
  const [resendDelayEnd, setResendDelayEnd] = useState(() =>
    method === MfaMethod.EMAIL ? Date.now() + CLIENT_RESEND_DELAY_SECONDS * 1000 : 0
  );
  const [, forceRender] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingResend, setIsLoadingResend] = useState(false);
  const [triesLeft, setTriesLeft] = useState<number | undefined>(undefined);
  const [showEnrollment, setShowEnrollment] = useState(false);
  const [newRecoveryCodes, setNewRecoveryCodes] = useState<string[] | null>(
    preview === "codes" ? PREVIEW_RECOVERY_CODES : null
  );
  const wasMfaEnabledRef = useRef(true);
  const [isMfaEnabled, setIsMfaEnabled] = useState(false);
  const [hasRecoveryCodes, setHasRecoveryCodes] = useState(true);
  const mfaTokenRef = useRef(getMfaTempToken());
  const [isRecoveringFromSetup, setIsRecoveringFromSetup] = useState(false);
  const { mutateAsync: activateMfa } = useActivateMfa();
  const logout = useLogoutUser();
  const { mutateAsync: generateWebAuthnAuthenticationOptions } = useGenerateAuthenticationOptions();
  const { mutateAsync: verifyWebAuthnAuthentication } = useVerifyAuthentication();
  const sendMfaToken = useSendMfaToken();
  const remainingResendSeconds = Math.max(0, Math.ceil((resendDelayEnd - Date.now()) / 1000));

  useEffect(() => {
    if (remainingResendSeconds <= 0) return undefined;
    const timer = window.setInterval(() => forceRender((x) => x + 1), 1000);
    return () => window.clearInterval(timer);
  }, [remainingResendSeconds > 0]);

  const loadMethods = async () => {
    try {
      const methods = await getMfaMethods();
      setUsableMethods(methods.usableMethods);
      setEnrollableMethods(methods.enrollableMethods);
      setHasRecoveryCodes(methods.hasRecoveryCodes ?? true);
      if (methods.usableMethods.length) {
        setActiveMethod(methods.challengeMethod);
        return methods;
      }
      if (methods.enrollableMethods.length) setShowEnrollment(true);
      return methods;
    } catch {
      // Keep the method select-organization returned; the user can still verify it or use a recovery code.
      return undefined;
    }
  };

  useEffect(() => {
    if (preview) return;
    fetchUserDetails()
      .then((user) => {
        wasMfaEnabledRef.current = Boolean(user.isMfaEnabled);
        setIsMfaEnabled(Boolean(user.isMfaEnabled));
      })
      .catch(() => {});

    setActiveMethod(method);
    hasSentEmailCodeRef.current = method === MfaMethod.EMAIL;
    loadMethods();
  }, [method]);

  const handleMfaTokenExpired = async () => {
    setIsLoading(false);
    SecurityClient.setMfaToken("");
    if (onSessionExpired) {
      await onSessionExpired();
      return;
    }
    toast.info("Your verification session expired. Try again to get a new code.");
    closeMfa?.();
  };

  const expectedCodeLength = showRecoveryCodeInput ? 8 : 6;
  const isLockedOut = typeof triesLeft === "number" && triesLeft <= 0;

  const switchToRecoveryCode = () => {
    SecurityClient.setMfaToken(mfaTokenRef.current);
    setShowEnrollment(false);
    setShowRecoveryCodeInput(true);
    setIsRecoveringFromSetup(true);
  };

  let recoveryToggleLabel = "Use authenticator code";
  if (isRecoveringFromSetup) recoveryToggleLabel = "Back to setup";
  else if (!showRecoveryCodeInput) recoveryToggleLabel = "Use a recovery code";
  else if (activeMethod === MfaMethod.WEBAUTHN) recoveryToggleLabel = "Use passkey instead";
  else if (activeMethod === MfaMethod.EMAIL) recoveryToggleLabel = "Use email code";

  const completeLogin = async () => {
    await successCallback({ needsFactorSetup: isRecoveringFromSetup });
    closeMfa?.();
    if (isRecoveringFromSetup) {
      const requiredLabels = (enrollableMethods.length ? enrollableMethods : [activeMethod])
        .map((requiredMethod) => MFA_METHOD_LABELS[requiredMethod].toLowerCase())
        .join(" or ");
      toast.info(
        `Set up your ${requiredLabels} in Personal Settings. Your organization requires it to sign in.`
      );
    }
  };

  const finalizeAfterMfaVerification = async (
    sessionToken: string,
    mfaMethod: MfaMethod,
    isRecoveryCodeFlow: boolean
  ) => {
    setTriesLeft(undefined);
    SecurityClient.setMfaToken("");
    SecurityClient.setToken(sessionToken);

    if (!isRecoveryCodeFlow && !wasMfaEnabledRef.current) {
      try {
        const { recoveryCodes } = await activateMfa({ selectedMfaMethod: mfaMethod });
        setNewRecoveryCodes(recoveryCodes);
        return;
      } catch {
        toast.error(
          "Your identity was verified, but two-factor setup couldn't be completed. You can set up recovery codes later from your account security settings.",
          { duration: Infinity }
        );
      }
    }

    await completeLogin();
  };

  const lockOut = async (text: string) => {
    toast.error(text);
    SecurityClient.setMfaToken("");
    SecurityClient.setToken("");
    SecurityClient.setSignupToken("");
    await logout.mutateAsync();
    navigate({ to: v4Path("/login") });
  };

  const countFailedAttempt = async (lockoutText: string) => {
    if (typeof triesLeft !== "number") {
      setTriesLeft(MAX_MFA_ATTEMPTS - 1);
      return false;
    }
    const newTriesLeft = triesLeft - 1;
    setTriesLeft(newTriesLeft);
    if (newTriesLeft > 0) return false;
    await lockOut(lockoutText);
    return true;
  };

  // Confirming a new authenticator doesn't spend its code, so the same code answers the challenge
  // the re-run org selection raises and the user isn't asked for a second one. A code whose time
  // window has passed is refused like a mistyped one, and the server counts it toward the lockout,
  // so the refusal goes through the same handling as a typed code.
  const verifyWithEnrollmentCode = async (code: string) => {
    setIsLoading(true);

    let sessionToken: string;
    try {
      ({ token: sessionToken } = await verifyMfaToken({
        email,
        mfaCode: code,
        mfaMethod: MfaMethod.TOTP
      }));
    } catch (error) {
      if (isMfaTokenExpiredError(error)) {
        await handleMfaTokenExpired();
        return;
      }
      toast.info("Enter the current code from your authenticator app to finish signing in.");
      const isLocked = await countFailedAttempt(
        "User is temporary locked due to multiple failed login attempts. Try again later. You can also reset your password now to proceed."
      );
      if (!isLocked) setIsLoading(false);
      return;
    }

    try {
      await finalizeAfterMfaVerification(sessionToken, MfaMethod.TOTP, false);
    } finally {
      setIsLoading(false);
    }
  };

  const verifyMfa = async () => {
    if (preview || !mfaCode.trim() || mfaCode.length !== expectedCodeLength) return;
    const verificationStartedAt = Date.now();
    setIsLoading(true);

    let sessionToken: string;
    try {
      const result = showRecoveryCodeInput
        ? await verifyRecoveryCode(mfaCode.trim())
        : await verifyMfaToken({ email, mfaCode: mfaCode.trim(), mfaMethod: activeMethod });
      sessionToken = result.token;
    } catch (error) {
      if (isMfaTokenExpiredError(error)) {
        await handleMfaTokenExpired();
        return;
      }
      const isLocked = await countFailedAttempt(
        "User is temporary locked due to multiple failed login attempts. Try again later. You can also reset your password now to proceed."
      );
      if (!isLocked) setIsLoading(false);
      return;
    }

    try {
      await waitForMinimumAuthVerificationLoading(verificationStartedAt);
      await finalizeAfterMfaVerification(sessionToken, activeMethod, showRecoveryCodeInput);
    } finally {
      setIsLoading(false);
    }
  };

  const handleResendMfaCode = async () => {
    if (preview) return;
    try {
      setIsLoadingResend(true);
      await sendMfaToken.mutateAsync({ email });
      setResendDelayEnd(Date.now() + CLIENT_RESEND_DELAY_SECONDS * 1000);
    } catch (err) {
      if (isMfaTokenExpiredError(err)) {
        setIsLoadingResend(false);
        await handleMfaTokenExpired();
        return;
      }
      console.error(err);
    } finally {
      setIsLoadingResend(false);
    }
  };

  const switchMethod = async (nextMethod: MfaMethod) => {
    setMfaCode("");
    setShowRecoveryCodeInput(false);
    setShowMoreOptions(false);
    setActiveMethod(nextMethod);
    if (nextMethod === MfaMethod.EMAIL && !hasSentEmailCodeRef.current) {
      hasSentEmailCodeRef.current = true;
      await handleResendMfaCode();
    }
  };

  const handleWebAuthnVerification = async () => {
    if (preview) return;
    const verificationStartedAt = Date.now();
    setIsLoading(true);
    const mfaToken = getMfaTempToken();

    let sessionToken: string;
    let verifyingMfaToken = false;
    try {
      SecurityClient.setMfaToken("");
      const options = await generateWebAuthnAuthenticationOptions();
      const authenticationResponse = await startAuthentication({ optionsJSON: options });
      const result = await verifyWebAuthnAuthentication({ authenticationResponse });
      if (!result.sessionToken) {
        setIsLoading(false);
        return;
      }
      SecurityClient.setMfaToken(mfaToken);
      verifyingMfaToken = true;
      const mfaResult = await verifyMfaToken({
        email,
        mfaCode: result.sessionToken,
        mfaMethod: MfaMethod.WEBAUTHN
      });
      sessionToken = mfaResult.token;
    } catch (error: any) {
      if (verifyingMfaToken && isMfaTokenExpiredError(error)) {
        await handleMfaTokenExpired();
        return;
      }
      console.error("WebAuthn verification failed:", error);
      let errorMessage = "Failed to verify passkey";
      if (error.name === "NotAllowedError") {
        errorMessage = "Passkey verification was cancelled or timed out";
      } else if (error.message) {
        errorMessage = error.message;
      }
      SecurityClient.setMfaToken(mfaToken);
      toast.error(errorMessage);
      const isLocked = await countFailedAttempt(
        "User is temporary locked due to multiple failed login attempts. Try again later."
      );
      if (!isLocked) setIsLoading(false);
      return;
    }

    try {
      await waitForMinimumAuthVerificationLoading(verificationStartedAt);
      await finalizeAfterMfaVerification(sessionToken, MfaMethod.WEBAUTHN, false);
    } finally {
      setIsLoading(false);
    }
  };

  if (newRecoveryCodes) {
    return (
      <RecoveryCodes
        recoveryCodes={newRecoveryCodes}
        isPending={isLoading}
        onContinue={async () => {
          if (preview) return;
          setIsLoading(true);
          try {
            await completeLogin();
          } finally {
            setIsLoading(false);
          }
        }}
      />
    );
  }

  const recoveryContact = isInfisicalCloud()
    ? "Contact support@infisical.com with proof of account ownership to start account recovery."
    : "Contact your instance administrator with proof of account ownership to start account recovery.";

  if (showEnrollment) {
    return (
      <MfaEnrollment
        methods={enrollableMethods.length ? enrollableMethods : [activeMethod]}
        onComplete={async (result) => {
          setShowEnrollment(false);
          await successCallback();
          const methods = await loadMethods();
          if (result.method === MfaMethod.TOTP && methods?.challengeMethod === MfaMethod.TOTP) {
            await verifyWithEnrollmentCode(result.totpCode);
          }
        }}
        onUseRecoveryCode={hasRecoveryCodes ? switchToRecoveryCode : undefined}
        // A first-time enrollee has no codes either, but nothing to recover.
        recoveryContact={isMfaEnabled ? recoveryContact : undefined}
      />
    );
  }

  let title = "Two-factor authentication";
  let description: React.ReactNode;
  if (showRecoveryCodeInput) {
    description = "Enter one of your backup recovery codes.";
  } else if (activeMethod === MfaMethod.EMAIL) {
    title = "Check your email";
    description = (
      <>
        Enter the code we sent to <span className={styles.recipient}>{email}</span>
      </>
    );
  } else if (activeMethod === MfaMethod.TOTP) {
    description = "Enter the verification code from your authenticator app.";
  } else if (activeMethod === MfaMethod.WEBAUTHN) {
    title = "Passkey authentication";
    description = "Use your registered passkey to continue.";
  }

  let resendLabel = "Resend code";
  if (isLoadingResend) resendLabel = "Resending";
  else if (remainingResendSeconds > 0) resendLabel = `Resend code in ${remainingResendSeconds}s`;

  const otherMethods = usableMethods.filter((usableMethod) => usableMethod !== activeMethod);
  const hasMoreOptions =
    otherMethods.length > 0 && !showRecoveryCodeInput && !isRecoveringFromSetup;

  const showRecoveryToggle = showRecoveryCodeInput || isRecoveringFromSetup || hasRecoveryCodes;
  const showResend = !showRecoveryCodeInput && activeMethod === MfaMethod.EMAIL;
  const hasActionRow = showResend || showRecoveryToggle || hasMoreOptions;
  const recoveryActions = (
    <Stack gap={8}>
      {hasActionRow && (
        <Inline justify="between">
          <Inline gap={16}>
            {showResend && (
              <Button
                type="button"
                variant="link"
                disabledReason={
                  (isLoadingResend && "Wait for the code to send") ||
                  (remainingResendSeconds > 0 && "Wait before requesting another code") ||
                  undefined
                }
                onClick={handleResendMfaCode}
              >
                {resendLabel}
              </Button>
            )}
            {showRecoveryToggle && (
              <Button
                type="button"
                variant="link"
                onClick={() => {
                  setMfaCode("");
                  if (isRecoveringFromSetup) {
                    SecurityClient.setMfaToken("");
                    setShowRecoveryCodeInput(false);
                    setIsRecoveringFromSetup(false);
                    setShowEnrollment(true);
                    return;
                  }
                  setShowRecoveryCodeInput(!showRecoveryCodeInput);
                }}
              >
                {recoveryToggleLabel}
              </Button>
            )}
          </Inline>
          {hasMoreOptions && (
            <Button
              type="button"
              variant="link"
              aria-controls="mfa-more-options"
              aria-expanded={showMoreOptions}
              iconRight={showMoreOptions ? ChevronUpIcon : ChevronDownIcon}
              onClick={() => setShowMoreOptions(!showMoreOptions)}
            >
              More options
            </Button>
          )}
        </Inline>
      )}
      {hasMoreOptions && (
        <AnimatedCollapse id="mfa-more-options" open={showMoreOptions}>
          <Stack gap={8}>
            {otherMethods.map((otherMethod) => (
              <Button
                key={otherMethod}
                type="button"
                variant="outline"
                size="lg"
                className="w-full"
                icon={MFA_METHOD_ICONS[otherMethod]}
                onClick={() => switchMethod(otherMethod)}
              >
                {MFA_METHOD_LABELS[otherMethod]}
              </Button>
            ))}
          </Stack>
        </AnimatedCollapse>
      )}
      {(showRecoveryCodeInput || !hasRecoveryCodes) && (
        <Text muted>
          {showRecoveryCodeInput ? "Lost your recovery codes?" : "Can't complete this step?"}{" "}
          {recoveryContact}
        </Text>
      )}
    </Stack>
  );

  return (
    <AuthPage
      variant="focused"
      pageTitle="Two-Factor Authentication"
      title={title}
      description={description}
      titleAction={
        onChangeAccount ? (
          <Button
            type="button"
            variant="link"
            aria-label={`Sign out ${email}`}
            onClick={onChangeAccount}
          >
            Sign out
          </Button>
        ) : undefined
      }
    >
      {activeMethod === MfaMethod.WEBAUTHN && !showRecoveryCodeInput ? (
        <Stack gap={16}>
          {typeof triesLeft === "number" && (
            <Alert tone="bad" title="Failed authentication">
              You have {triesLeft} attempt(s) remaining.
            </Alert>
          )}
          <Button
            type="button"
            variant="accent"
            size="lg"
            className="w-full"
            loading={isLoading}
            disabledReason={isLockedOut ? "Too many failed attempts" : undefined}
            onClick={handleWebAuthnVerification}
          >
            Authenticate with passkey
          </Button>
          {recoveryActions}
        </Stack>
      ) : (
        <CodeForm
          key={showRecoveryCodeInput ? "recovery" : activeMethod}
          label={showRecoveryCodeInput ? "Recovery code" : "Verification code"}
          length={expectedCodeLength}
          alphanumeric={showRecoveryCodeInput}
          value={mfaCode}
          onChange={setMfaCode}
          onSubmit={verifyMfa}
          isPending={isLoading}
          isDisabled={isLockedOut}
          error={
            typeof triesLeft === "number"
              ? `Invalid code. You have ${triesLeft} attempt(s) remaining.`
              : undefined
          }
        >
          {recoveryActions}
        </CodeForm>
      )}
    </AuthPage>
  );
};
