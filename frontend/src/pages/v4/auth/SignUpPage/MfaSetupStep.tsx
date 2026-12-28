import { type ReactNode, useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { toast } from "@infisical/cipher/ui/sonner";
import { Text } from "@infisical/cipher/ui/text";

import {
  getSignupMfaMethods,
  SIGNUP_MFA_ENABLE_FAILED_MESSAGE,
  useSignupMfaSetup
} from "@app/components/auth/signupMfaSetup";
import { MFA_METHOD_ICONS, MFA_METHOD_LABELS } from "@app/components/mfa/setup/types";
import { MfaMethod } from "@app/hooks/api/auth/types";
import type { SignupMfaPromptEntry } from "@app/lib/analytics";

import { personalDemo } from "../../data/personal/demo";
import { AuthPage } from "../components/AuthPage";
import { TotpVerify, WebAuthnVerify } from "../components/MfaMethodSetup";
import { RecoveryCodes } from "../components/RecoveryCodes";

type Props = {
  orgId: string;
  entry: SignupMfaPromptEntry;
  onComplete: () => void;
  progress?: ReactNode;
  isPreview?: boolean;
};

export const MfaSetupStep = ({ orgId, entry, onComplete, progress, isPreview }: Props) => {
  const [selectedMethod, setSelectedMethod] = useState<MfaMethod | null>(null);
  const { recoveryCodes, isEnabling, skip, enable } = useSignupMfaSetup({
    orgId,
    entry,
    onDone: onComplete,
    onEnableFailed: () => toast.error(SIGNUP_MFA_ENABLE_FAILED_MESSAGE)
  });
  const enrollmentApi = isPreview ? personalDemo : undefined;
  const handleVerified = isPreview ? onComplete : enable;
  const methods = getSignupMfaMethods();

  if (recoveryCodes) {
    return (
      <RecoveryCodes recoveryCodes={recoveryCodes} onContinue={onComplete} progress={progress} />
    );
  }

  return (
    <AuthPage
      pageTitle="Sign Up"
      title="Secure your account"
      description="Add a second factor so a password alone can't sign in to your account."
      progress={progress}
      variant="focused"
    >
      {selectedMethod ? (
        <Stack gap={16}>
          {selectedMethod === MfaMethod.TOTP ? (
            <TotpVerify api={enrollmentApi} onVerified={handleVerified} />
          ) : (
            <WebAuthnVerify api={enrollmentApi} onVerified={handleVerified} />
          )}
        </Stack>
      ) : (
        <Stack gap={8}>
          {methods.map((method) => (
            <Button
              key={method}
              type="button"
              variant="outline"
              size="lg"
              className="w-full"
              icon={MFA_METHOD_ICONS[method]}
              onClick={() => setSelectedMethod(method)}
            >
              {MFA_METHOD_LABELS[method]}
            </Button>
          ))}
        </Stack>
      )}
      <Inline justify="between">
        {selectedMethod ? (
          <Button
            type="button"
            variant="link"
            onClick={() => setSelectedMethod(null)}
            disabledReason={isEnabling ? "Turning on two-factor authentication" : undefined}
          >
            Choose a different method
          </Button>
        ) : (
          <Text muted>You can set this up later in Personal Settings.</Text>
        )}
        <Button
          type="button"
          variant="ghost"
          onClick={isPreview ? onComplete : skip}
          disabledReason={isEnabling ? "Turning on two-factor authentication" : undefined}
        >
          Skip for now
        </Button>
      </Inline>
    </AuthPage>
  );
};
