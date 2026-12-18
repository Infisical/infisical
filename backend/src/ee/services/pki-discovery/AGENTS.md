# Certificate discovery backend

Invariants for `pki-discovery-*` and `pki-installation-*` that the code doesn't state on its own.

- A discovery job (`pki_discovery_configs`) has a `discoveryType`: `network` (TLS handshakes, optional job
  gateway), `linux-server` (files over SSH), `windows-server` (the LocalMachine certificate store over
  WinRM) or `kubernetes` (`kubernetes.io/tls` secrets through the Kubernetes API). Every type records its run
  through `pki-discovery-scan-run-fns.ts` and parses certificates with `parseCertificateDer`.
- Linux Server jobs never have their own gateway. Each SSH connection must use a gateway or pool, and the
  gateway (`packages/gateway-v2/certscan/` in the CLI repo, RPC `/v1/scan-certificates`) lists, reads and parses
  the files. Private keys never reach the backend. Old gateways lack `capabilities.certificateScan` and get an
  "update the gateway" message.
- Windows Server discovery follows the same rules over WinRM connections: RPC `/v1/scan-certificates` on the
  WinRM ALPN, capability `windowsCertificateScan`. The gateway always reads `CA` and `Root` to build chains, but
  only returns certificates from the requested stores. Installations are `os_store`, keyed on
  `Cert:\LocalMachine\<store>\<thumbprint>` instead of a file path, and never take a password.
- Kubernetes discovery follows the same rules over Kubernetes connections, one per cluster: RPC
  `/v1/scan-kubernetes-certificates` on the Discovery ALPN, capability `kubernetesCertificateScan`. The
  Kubernetes API cannot return a TLS secret without its key, so the gateway lists the secrets and returns
  only certificates; never list secrets from the backend, not even for a connection that has a token. A TLS
  secret's certificate is imported whether or not it is a CA, and there is no standalone CA option.
- The host types and Kubernetes share `executeHostScan`, `resolveScanConnection` and `runGatewayScan` in
  `pki-discovery-host-scan-fns.ts`; a new type supplies one `THostScanDefinition` (label, app, capability,
  schema, per-connection scan) and adds it to the service's `HOST_DISCOVERY_TYPES` and the queue.
- Host scans take a per-connection slot (`connectionAccessService.tryClaimJobSlot`), shared with PKI syncs.
- Nothing raw reaches users: gateway, transport and file errors map to product messages; raw text is logged.
- Installation identity is `hostIdentifier` (connection host, plus `:port` unless it is the protocol default: 22 for SSH, 5985 or 5986 for WinRM over HTTP or HTTPS) + real path + gateway or
  pool id. The name is `<hostname>:<path>`, or `<hostIdentifier>:<path>` without a hostname, and never affects
  identity.
- A Kubernetes installation's identity is the cluster ID (the UID of the `kube-system` namespace, read on every
  scan) + namespace + secret name (`computeKubernetesSecretFingerprint`). Keep the gateway and pool id out of
  it: a redeployed gateway gets a new id, and the same cluster can be reached through several connections.
  `clusterName` is the connection's name and never affects identity. A name the scan generated (it ends with the
  secret's path) follows it; a name the user set is kept.
- `parseCertificateDer` names algorithms through `extractCertificateAlgorithms`, the same helper import uses, so
  discovered certificates carry the `CertKeyAlgorithm` values (`RSA_2048`, `EC_prime256v1`, `ML-DSA-65`) the PQC views
  and the Algorithm filter match on. Do not reintroduce a discovery-only mapping.
- A scan that finds an existing `source = discovered` certificate refreshes its key and signature algorithms when they
  differ; certificates from any other source are never rewritten by discovery.
- Host scans only add or refresh certificate links, never remove them. A certificate that left a file keeps its
  old `lastSeenAt`.
- A Kubernetes scan is the one that removes. A secret read whole replaces its installation's certificate links,
  and `removeMissingKubernetesSecrets` deletes the cluster's installations, in the whole project and whichever
  job found them, whose secret is gone or holds no certificate. It acts only on a scope the gateway reports as
  `ok` (every page listed); `partial`, `forbidden`, `failed`, `skipped` and any status the backend does not
  know remove nothing, and a secret that is listed but unreadable keeps its installation.
- Keystore passwords live on the installation (`encryptedCredentials`), never on the job, and are never returned
  (`sanitizePkiInstallation`). They are looked up by installation identity, not by the connection that found the
  file. Only PKCS#12 takes a password.
- Setting a password queues a single-file rescan on the `PkiDiscoveryRescan` queue (`pki-discovery-rescan-fns.ts`),
  which reads the installation from the primary.
