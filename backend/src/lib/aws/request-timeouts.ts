// For AWS calls that run in the background and send no large bodies. `requestTimeout` alone only logs a warning, and it
// stops once the headers arrive, so ending a call that never answers takes `throwOnRequestTimeout`, and ending one whose
// body stalls takes `socketTimeout`.
export const AWS_BACKGROUND_REQUEST_TIMEOUTS = {
  connectionTimeout: 10_000,
  requestTimeout: 30_000,
  socketTimeout: 30_000,
  throwOnRequestTimeout: true
};
