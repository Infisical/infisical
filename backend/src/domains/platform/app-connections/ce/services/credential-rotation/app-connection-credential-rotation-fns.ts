import { AxiosError } from "axios";

import { getConfig } from "@app/lib/config/env";

import { TRotationTiming } from "../../models/credential-rotation/rotation-schedule";

export const rotationTiming = (): TRotationTiming => {
  const { isRotationDevelopmentMode, isTestMode } = getConfig();
  return { isDevelopmentMode: Boolean(isRotationDevelopmentMode), isTestMode: Boolean(isTestMode) };
};

const MAX_MESSAGE_LENGTH = 1024;

export const parseRotationErrorMessage = (err: unknown): string => {
  let errorMessage = "Infisical encountered an issue while rotating credentials: ";

  if (err instanceof AxiosError) {
    errorMessage += err?.response?.data
      ? JSON.stringify(err?.response?.data)
      : (err?.message ?? "An unknown error occurred.");
  } else {
    errorMessage += (err as Error)?.message || "An unknown error occurred.";
  }

  return errorMessage.length <= MAX_MESSAGE_LENGTH
    ? errorMessage
    : `${errorMessage.substring(0, MAX_MESSAGE_LENGTH - 3)}...`;
};

export const getCredentialRotationJobOptions = ({
  id,
  nextRotationAt
}: {
  id: string;
  nextRotationAt: Date | null;
}) => {
  const appCfg = getConfig();

  return {
    jobId: `app-connection-credential-rotation-rotate-${id}`,
    attempts: appCfg.isRotationDevelopmentMode ? 1 : 5,
    removeOnFail: true,
    removeOnComplete: true,
    backoff: {
      type: "exponential" as const,
      delay: 1000
    },
    delay: nextRotationAt ? Number(nextRotationAt) - Date.now() : undefined
  };
};
