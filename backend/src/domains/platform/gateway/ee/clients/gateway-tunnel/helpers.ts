// Retry only when nothing can have reached the target. A half-applied change replayed on a second member would apply
// twice. `transportError` is never cleared, so requiring that no channel established is what bounds it.
export const isGatewayTransportFailure = ({
  transportError,
  establishedChannel
}: {
  transportError: string;
  establishedChannel: boolean;
}): boolean => Boolean(transportError) && !establishedChannel;
