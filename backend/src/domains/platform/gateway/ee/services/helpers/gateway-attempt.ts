// Retry only when nothing can have reached the target. A half-applied change replayed on a second member would apply
// twice. An early tunnel can fail while a later one reaches the target, so a transport failure alone is not enough.
export const isAttemptRetryable = ({
  transportFailed,
  tunnelEstablished,
  isTransportError
}: {
  transportFailed: boolean;
  tunnelEstablished: boolean;
  isTransportError: boolean;
}): boolean => (transportFailed || isTransportError) && !tunnelEstablished;
