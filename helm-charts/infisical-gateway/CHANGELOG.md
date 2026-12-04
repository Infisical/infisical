## 1.6.2 (Unreleased)
* Bumped the default CLI image from `0.44.6` to `0.45.18`.
* The gateway's TLS listener now accepts only TLS 1.3, which Infisical and the CLI already support. Its SSH connection to the relay prefers the hybrid `mlkem768x25519-sha256` key exchange and falls back to classical key exchange with older relays.

## 1.6.1 (Unreleased)
* Bumped the default CLI image from `0.43.134` to `0.44.6`.

## 1.6.0 (September 29, 2026)
* Added GCP auth enrollment (`gateway.enrollment.method: gcp`). The gateway proves its identity with a token from the GCP metadata server, so no credential is distributed to the cluster or the VM.
* Added `gateway.enrollment.gcp.gatewayId`, `gateway.enrollment.gcp.type` and `gateway.enrollment.gcp.serviceAccountKeyFilePath`.
* Added `extraVolumes` and `extraVolumeMounts`, which are what mount a service account key file for `gateway.enrollment.gcp.type: iam`. Setting `serviceAccountKeyFilePath` without them now fails the render instead of crash-looping the pod on a missing file.
* Bumped the default CLI image from `0.43.131` to `0.43.134`, the first release containing `--enroll-method=gcp`. Pinning `image.tag` to an older release makes `gateway.enrollment.method: gcp` crash-loop the pod on `unknown flag: --gcp-auth-type`.

## 1.5.0 (September 7, 2026)
* Added `gateway.listenAddress`, a `host:port` that Infisical dials to reach the gateway, which runs it in direct listen mode instead of connecting out to a relay. Leave it empty for relay mode.
* The container port and the Service's `targetPort` are both derived from `gateway.listenAddress`, so they cannot drift from the port the gateway binds. A malformed value fails the render.
* **Breaking:** the Service is created only in direct listen mode. A relay-mode gateway accepts no inbound connections, so the chart no longer creates a Service for one. Relay-mode installs upgrading from 1.4.0 will have their Service removed.
* **Breaking:** `service.port` now defaults to `""`, meaning the port from `gateway.listenAddress`, rather than `80`. A Service answering on any other port is unreachable at the address registered with Infisical. Set it explicitly to put a different port in front of the gateway.
* `gateway.relayName` and `gateway.listenAddress` can be set together to run both transports. Infisical then prefers the direct address and falls back to the relay.
* Bumped the default CLI image from `0.43.123` to `0.43.131`, the first release containing `--listen-address`. Pinning `image.tag` to an older release makes `gateway.listenAddress` crash-loop the pod on `unknown flag: --listen-address`.

## 1.4.0 (August 6, 2026)
* Added Kubernetes auth enrollment (`gateway.enrollment.method: kubernetes`). The gateway authenticates with the projected service account token of its own pod, so no enrollment token or cloud credential needs to be distributed to the cluster.
* Added `gateway.enrollment.kubernetes.gatewayId` and `gateway.enrollment.kubernetes.serviceAccountTokenPath`.
* Bumped the default CLI image from `0.43.84` to `0.43.123`, the first release containing `--enroll-method=kubernetes`.
* The default CLI requires a positional gateway name. The legacy machine-identity flow now passes `gateway.name` as `gateway start <name>` when set.
* Added `gateway.enrollment.kubernetes.externalTokenReview`. Installing with `serviceAccount.createAsAuthDelegator` disabled now fails unless this is set, since the gateway would otherwise start but never be able to have its token reviewed.

## 1.3.0 (August 5, 2026)
* Added `extraArgs` for appending additional command-line arguments to the gateway container.

## 1.2.0 (July 17, 2026)
* Added `extraEnv` for injecting additional environment variables into the gateway container.
* Added `extraEnvFrom` for loading environment variables from Secrets or ConfigMaps.
* Added `extraObjects` for deploying additional Kubernetes manifests alongside the chart.

## 1.1.0 (May 11, 2026)
* Added support for the new enrollment-based gateway registration flow (`gateway.enrollment.method: token` or `aws`).
* Added PersistentVolumeClaim support (`persistence.*`) for credential storage across pod restarts.
* Added optional Secret template for inline enrollment token values (`gateway.enrollment.token.value`).
* Updated default CLI image version from `0.43.39` to `0.43.84`.
* The legacy machine identity flow (`secret.name` with envFrom) remains fully supported when `gateway.enrollment.method` is unset.

## 1.0.4 (December 9, 2025)
* Updated default CLI image version from `0.43.0` to `0.43.39`.
* Added new `gateway.pamSessionRecordingsDirectory`, allowing users to specify the folder where temporary session recording files for PAM are stored. Defaults to `/var/lib/infisical/session_recordings`
* Added volume mounts for the user-specified `pamSessionRecordingsDirectory` path, and `/var/lib/infisical` for cached relay data.

## 1.0.3 (November 14, 2025)
* Added support for setting the image repository by setting `image.repository`. Defaults to `infisical/cli`.

## 0.0.41 (June 10, 2025)
* Added new gateway action for fully off-loading CA certificate, cluster URL, and token management to the gateway.
* Structural improvements

## 0.0.4 (June 7th, 2025)
* Improvements to HTTP proxy error handling.

## 0.0.3 (June 6, 2025)

* Minor fix for handling malformed URLs for HTTP forwarding.

## 0.0.2 (June 6, 2025)

* Bumped default CLI image version from 0.41.1 -> 0.41.8.
   * This new image version supports using the gateway as a token reviewer for the Identity Kubernetes Auth method. 

## 0.0.1 (May 1, 2025)

* Initial helm release.