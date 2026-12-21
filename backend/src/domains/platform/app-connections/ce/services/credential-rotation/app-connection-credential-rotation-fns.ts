import { TRotationTiming } from "../../models/credential-rotation/rotation-schedule";

const MAX_MESSAGE_LENGTH = 1024;

export const parseRotationErrorMessage = (err: unknown): string => {
  const errorMessage = `Infisical encountered an issue while rotating credentials: ${
    (err as Error)?.message || "An unknown error occurred."
  }`;

  return errorMessage.length <= MAX_MESSAGE_LENGTH
    ? errorMessage
    : `${errorMessage.substring(0, MAX_MESSAGE_LENGTH - 3)}...`;
};

export const getCredentialRotationJobOptions = (
  { id, nextRotationAt }: { id: string; nextRotationAt: Date | null },
  timing: TRotationTiming
) => ({
  jobId: `app-connection-credential-rotation-rotate-${id}`,
  attempts: timing.isDevelopmentMode ? 1 : 5,
  removeOnFail: true,
  removeOnComplete: true,
  backoff: {
    type: "exponential" as const,
    delay: 1000
  },
  delay: nextRotationAt ? Number(nextRotationAt) - Date.now() : undefined
});
