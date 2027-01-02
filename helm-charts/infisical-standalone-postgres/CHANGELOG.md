## 1.12.20
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.31` to `v0.167.32`.
* Updated the default Infisical image (`appVersion`) from `v0.167.30` to `v0.167.31`.
* Updated the default Infisical image (`appVersion`) from `v0.167.29` to `v0.167.30`.

Upgrade notes:
* Agent Vault refuses heavy response masking patterns (`v0.167.30`): Creating an Agent Vault service, or adding a response masking pattern to one, now refuses a pattern with a counted repeat on a broad Unicode class, such as `\pL{1,40}`. Patterns already saved on a service keep working. Write the pattern with `+` instead of a counted repeat, for example `\pL+` instead of `\pL{1,40}`.
* Approval policy emails come from alerts (`v0.167.30`): Secret access and change policies email their approvers through the policy's alerts. The upgrade adds these alerts to existing policies, but a policy created afterwards through the API or Terraform emails no approver until it has one. Wherever scripts or Terraform create access or change policies, also create an alert for the policy's requested and bypassed events with an email channel whose recipient is `approvers`.
* Classic web UI removed (`v0.167.30`): The Classic web UI is gone, and users who had switched back to it now open the new UI. Pages that lived under /v4 during the rollout now live at their root paths, and old /v4 links redirect there. No action required. OAuth callback URLs registered with providers keep working unchanged.
* GitHub App registration follows Require Gateway Pools (`v0.167.30`): In organizations with Require Gateway Pools turned on, POST /api/v1/github-apps/manifest/initiate now refuses a gatewayId with a 400, as app connection create and update already do. When registering a GitHub App through a gateway in such an organization, pass gatewayPoolId instead of gatewayId.
* A user can register at most 20 passkeys (`v0.167.30`): Registering a 21st passkey is now refused with a 400. Users who already have more keep them and can still sign in with them. No action required. A user at the limit removes a passkey they no longer use before registering another.
* Deprecated certificate issue and sign routes enforce plan caps (`v0.167.30`): The deprecated POST /api/v1/pki/ca/:caId/issue-certificate, /api/v1/pki/ca/:caId/sign-certificate, /api/v1/pki/certificates/issue-certificate and /api/v1/pki/certificates/sign-certificate routes now enforce your license's maximum certificates, wildcard certificate and SANs per certificate limits, and return 400 once a limit is reached. No action required unless your license sets these limits. If it does, keep certificate counts and requested SANs within them or raise the limits before they are reached, since the v3 certificate routes enforce the same limits.
* Certificate Authorities, Policies, and Profiles require per-resource Admin or Operator access (`v0.167.30`): Certificate Manager Product Admins no longer get implicit Admin or Operator access on Certificate Authorities, Certificate Policies, and Certificate Profiles they hold no role on. The migration makes existing permanent Product Admins (users, machine identities, and groups) Admins on existing items, and everyone else starts with Read access. After upgrading, grant Admin or Operator access under Manage Access (or the resource access API) to temporary Product Admins, custom project role holders, newly added Product Admins, and Terraform machine identities that need to change these items. An item created by a previous-version pod during the rolling deploy has no Admin, so have a Product Admin claim it with "Get admin access".
* Certificate Manager request input limits (`v0.167.30`): Certificate Manager routes now reject request lists over 100 entries (policy and profile rules, members, approvers, profile and sync certificate IDs, ACME identifiers) and more than 10 approval steps. They also reject ACME identifiers over 253 characters, more than 10 ACME account contacts or contacts over 320 characters, SAN rule values over 255 characters, and imported PEMs over 64 KB. Before upgrading, update scripts, ACME clients or Terraform that send Certificate Manager values over these limits.
* Size limits on identity, role, membership and SSO request fields (`v0.167.30`): The API now refuses with a 422 request bodies past new size limits, among them more than 1000 trusted IPs on an identity auth method, more than 50 metadata entries or JWT/OIDC bound claims, a bound claim value over 8192 characters, more than 500 permission rules on a role or additional privilege, more than 50 roles on a membership, and more than 1000 emails or usernames in one project invite. No action required for typical setups. If you script these endpoints with very large payloads, split invites into batches of 1000 or fewer; roles, privileges, memberships, metadata and bound claims replace the whole set on each update, so trim those to the limit instead of splitting them.
* Managed MCP gateway shows as Not Connected on the previous version (`v0.167.30`): The upgrade adds a "Managed by Infisical" MCP gateway to every Agent Vault project. The previous version shows it as Not Connected with no MCP URL and lets an admin delete it. No action required. Do not delete or rotate that gateway while any pod still runs the previous version, including after a rollback to it. On the new version it works, and one that was deleted is created again.
* Approver emails can be missed or doubled during the upgrade (`v0.167.30`): While pods of the previous version still run, approvers of a secret access or change request created then can get its email twice or not at all, because only the new version sends it through the policy's alerts. No action required. Approvers still get an in-app notification for every request, and once every pod runs the new version each approver gets one email.
* ML-KEM keys break older pods and UI during rolling upgrades or rollback (`v0.167.30`): Projects that contain an encapsulate-decapsulate ML-KEM key cannot be rendered in the previous version's v3 or v4 KMS UI. Previous-version pods lack the ML-KEM endpoints and reject public-key retrieval plus single and bulk private-key exports for those keys. Finish upgrading all Infisical pods before creating or importing ML-KEM keys or granting the encapsulate or decapsulate permissions. Before rolling back, export any permitted ML-KEM backups while the newer version is running, migrate dependent workloads and rewrap data keys under a key the previous version supports, verify recovery, turn off Delete Protection on any remaining ML-KEM keys, and delete them (or defer rollback).
* Agent Vault refuses heavy response masking patterns (`v0.167.31`): Creating an Agent Vault service, or adding a response masking pattern to one, now refuses a pattern with a counted repeat on a broad Unicode class, such as `\pL{1,40}`. Patterns already saved on a service keep working. Write the pattern with `+` instead of a counted repeat, for example `\pL+` instead of `\pL{1,40}`.
* Approval policy emails come from alerts (`v0.167.31`): Secret access and change policies email their approvers through the policy's alerts. The upgrade adds these alerts to existing policies, but a policy created afterwards through the API or Terraform emails no approver until it has one. Wherever scripts or Terraform create access or change policies, also create an alert for the policy's requested and bypassed events with an email channel whose recipient is `approvers`.
* Classic web UI removed (`v0.167.31`): The Classic web UI is gone, and users who had switched back to it now open the new UI. Pages that lived under /v4 during the rollout now live at their root paths, and old /v4 links redirect there. No action required. OAuth callback URLs registered with providers keep working unchanged.
* GitHub App registration follows Require Gateway Pools (`v0.167.31`): In organizations with Require Gateway Pools turned on, POST /api/v1/github-apps/manifest/initiate now refuses a gatewayId with a 400, as app connection create and update already do. When registering a GitHub App through a gateway in such an organization, pass gatewayPoolId instead of gatewayId.
* A user can register at most 20 passkeys (`v0.167.31`): Registering a 21st passkey is now refused with a 400. Users who already have more keep them and can still sign in with them. No action required. A user at the limit removes a passkey they no longer use before registering another.
* Deprecated certificate issue and sign routes enforce plan caps (`v0.167.31`): The deprecated POST /api/v1/pki/ca/:caId/issue-certificate, /api/v1/pki/ca/:caId/sign-certificate, /api/v1/pki/certificates/issue-certificate and /api/v1/pki/certificates/sign-certificate routes now enforce your license's maximum certificates, wildcard certificate and SANs per certificate limits, and return 400 once a limit is reached. No action required unless your license sets these limits. If it does, keep certificate counts and requested SANs within them or raise the limits before they are reached, since the v3 certificate routes enforce the same limits.
* Certificate Authorities, Policies, and Profiles require per-resource Admin or Operator access (`v0.167.31`): Certificate Manager Product Admins no longer get implicit Admin or Operator access on Certificate Authorities, Certificate Policies, and Certificate Profiles they hold no role on. The migration makes existing permanent Product Admins (users, machine identities, and groups) Admins on existing items, and everyone else starts with Read access. After upgrading, grant Admin or Operator access under Manage Access (or the resource access API) to temporary Product Admins, custom project role holders, newly added Product Admins, and Terraform machine identities that need to change these items. An item created by a previous-version pod during the rolling deploy has no Admin, so have a Product Admin claim it with "Get admin access".
* Certificate Manager request input limits (`v0.167.31`): Certificate Manager routes now reject request lists over 100 entries (policy and profile rules, members, approvers, profile and sync certificate IDs, ACME identifiers) and more than 10 approval steps. They also reject ACME identifiers over 253 characters, more than 10 ACME account contacts or contacts over 320 characters, SAN rule values over 255 characters, and imported PEMs over 64 KB. Before upgrading, update scripts, ACME clients or Terraform that send Certificate Manager values over these limits.
* Size limits on identity, role, membership and SSO request fields (`v0.167.31`): The API now refuses with a 422 request bodies past new size limits, among them more than 1000 trusted IPs on an identity auth method, more than 50 metadata entries or JWT/OIDC bound claims, a bound claim value over 8192 characters, more than 500 permission rules on a role or additional privilege, more than 50 roles on a membership, and more than 1000 emails or usernames in one project invite. No action required for typical setups. If you script these endpoints with very large payloads, split invites into batches of 1000 or fewer; roles, privileges, memberships, metadata and bound claims replace the whole set on each update, so trim those to the limit instead of splitting them.
* Managed MCP gateway shows as Not Connected on the previous version (`v0.167.31`): The upgrade adds a "Managed by Infisical" MCP gateway to every Agent Vault project. The previous version shows it as Not Connected with no MCP URL and lets an admin delete it. No action required. Do not delete or rotate that gateway while any pod still runs the previous version, including after a rollback to it. On the new version it works, and one that was deleted is created again.
* Approver emails can be missed or doubled during the upgrade (`v0.167.31`): While pods of the previous version still run, approvers of a secret access or change request created then can get its email twice or not at all, because only the new version sends it through the policy's alerts. No action required. Approvers still get an in-app notification for every request, and once every pod runs the new version each approver gets one email.
* ML-KEM keys break older pods and UI during rolling upgrades or rollback (`v0.167.31`): Projects that contain an encapsulate-decapsulate ML-KEM key cannot be rendered in the previous version's v3 or v4 KMS UI. Previous-version pods lack the ML-KEM endpoints and reject public-key retrieval plus single and bulk private-key exports for those keys. Finish upgrading all Infisical pods before creating or importing ML-KEM keys or granting the encapsulate or decapsulate permissions. Before rolling back, export any permitted ML-KEM backups while the newer version is running, migrate dependent workloads and rewrap data keys under a key the previous version supports, verify recovery, turn off Delete Protection on any remaining ML-KEM keys, and delete them (or defer rollback).
* Agent Vault session list puts active sessions first (`v0.167.32`): GET /api/v1/agent-vault/sessions lists active sessions before revoked and expired ones, newest first within each group. The previous version ordered every session by creation time alone. If a script reads only the first page to find the most recently created sessions, have it read every page and sort by createdAt.
* Certificate sync failure alerts can be missed during a rolling upgrade (`v0.167.32`): While pods of the previous version still run, an older alert worker can claim a certificate sync failure event and mark it failed before an upgraded worker processes it. Existing in-app notifications are unaffected. Finish upgrading all backend pods before creating certificate sync failure alerts.

## 1.12.19
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.28` to `v0.167.29`.

Upgrade notes:
* Agent Vault projects without OAuth variables can't add them (`v0.167.29`): POST /api/v1/agent-vault/variables returns a 400 for an OAuth variable in an Agent Vault project that has no OAuth variables yet. Projects that already have one keep working unchanged. Before upgrading, change scripts that create OAuth variables in new Agent Vault projects to give each service its own OAuth sign-in instead. See https://infisical.com/docs/documentation/platform/agent-vault/moving-off-variables#oauth-variables.
* Infrastructure Management runs, state and locks moved under stacks (`v0.167.29`): Each Infrastructure Management project now holds stacks, and an existing project that has runs, state, saved settings or a connected repository gets one named "default". The run, state, state version and lock routes under /api/v1/iac/projects/{projectId}/ return 404 at their old paths, and engine, working directory and auto-apply are no longer fields of /settings, nor triggerPaths of /vcs-connection. Change API clients to list stacks with GET /api/v1/iac/projects/{projectId}/stacks and call the same routes under /api/v1/iac/projects/{projectId}/stacks/{stackId}/, and to set engine, working directory, auto-apply and triggerPaths with PATCH on the stack.
* Infrastructure Management commit status renamed per stack (`v0.167.29`): The GitHub commit status of a run is now named infisical/iac/{stackId} instead of infisical/iac/{projectId}, so a branch protection rule that requires the old name never passes, and a run still in progress during the upgrade leaves its old status pending. In each repository with a branch protection rule that requires an infisical/iac/ status, replace it with the status of each stack after the next run reports it.
* Certificate templates and subscribers removed from the UI (`v0.167.29`): The Certificate Manager pages for legacy certificate templates and subscribers are removed. Existing templates and subscribers, including template EST settings, keep working, but you can only view or change them through the API until the API is removed in a later release. Move certificate issuance, including EST clients, to certificate profiles under Applications, following https://infisical.com/docs/documentation/platform/pki/migration. Until then, find existing records with `GET /api/v2/pki/certificate-templates?projectId=<projectId>` and `GET /api/v1/projects/<projectId>/pki-subscribers`, and manage template EST settings through `/api/v1/pki/certificate-templates/<templateId>/est-config`.
* MCP server tool names start with `secrets-management.` (`v0.167.29`): Every Secrets Management tool on the hosted MCP server is renamed with a `secrets-management.` prefix, such as `secrets-management.list-secrets` instead of `list-secrets`. The old names no longer work. Update MCP client allow-lists, prompts, and skills that name a tool by its old name, and audit log filters on MCP permission denials, which now record the new name.
* The Member role can no longer create gateway pools (`v0.167.29`): POST /api/v1/gateway-pools now returns a 403 for users and machine identities with the built-in Member organization role. Members can still list gateway pools and attach them to resources, and pools they created in the previous version stay in place. Give users or machine identities that create gateway pools a custom organization role with Create Gateway Pools, and Edit Gateway Pools to add gateways to them. Custom roles copied from Member keep the permission until you remove it.
* The new web UI opens by default, with Classic as a fallback (`v0.167.29`): Every user now opens the new web UI, including sign-in, sign-up, OAuth consent and public secret sharing pages. Self-hosted instances never got the earlier gradual rollout, so most users see it for the first time after this upgrade. No action required. Until a later release removes Classic, a user can switch back to it from the account menu or Personal settings, and the choice applies only in that browser.
* Responses to outbound requests are limited to 10 MB (`v0.167.29`): Requests Infisical makes to external services (app connections, secret syncs, webhooks, dynamic secrets) now fail when the response is larger than 10 MB, unless that integration sets its own limit. No action required. If an integration starts failing with "Response exceeded the 10 MB size limit", report it so its limit can be raised.
* REDIS_SENTINEL_ENABLE_TLS now enables TLS (`v0.167.29`): With REDIS_SENTINEL_ENABLE_TLS=true, Infisical now connects to Redis Sentinel and the Redis nodes over TLS. The previous version ignored the setting and connected in plaintext, so an instance whose Sentinel or Redis nodes do not accept TLS no longer starts. Before upgrading, enable TLS on every Sentinel and Redis node with a certificate that matches the address Sentinel announces, and set NODE_EXTRA_CA_CERTS for a private CA. Otherwise, set REDIS_SENTINEL_ENABLE_TLS=false.
* Managing linked machine identities in sub-organizations needs link-identity (`v0.167.29`): Linking a root organization machine identity into a sub-organization, changing its roles there or unlinking it now requires the new link-identity permission on the caller's root organization role. The built-in admin role has it; users whose root role is a custom role can no longer do these until it is added. After upgrading, add Link Identity under Sub-Organizations to each custom root organization role that should manage linked machine identities in sub-organizations.
* Agent Vault services not yet signed in to OAuth on the previous version (`v0.167.29`): An Agent Vault service can now be saved with OAuth settings before anyone signs it in, and shows Not Connected until then. Pods still on the previous version, during the rolling deploy or after a rollback, forward requests to such a service without an OAuth token instead of refusing them. Wait until every pod runs the new version before saving Agent Vault services that aren't signed in yet. Before rolling back, sign in or delete any Agent Vault service that shows Not Connected.
* Certificate alert "Send one email to all recipients" during a rolling deploy (`v0.167.29`): While pods of the previous version still run, saving a certificate alert's email channels on one of them drops the "Send one email to all recipients" setting, and alerts those pods send go out as one email per recipient. Wait until every pod runs the new version before creating or editing certificate alerts. If some were saved during the rollout, reopen them afterwards and turn the setting on where you want it.
* Startup migration on certificate_requests waits up to 10 seconds for each lock (`v0.167.29`): A startup migration adds a constraint to certificate_requests and waits at most 10 seconds for each lock on the table and its partitions. If a long query or transaction holds one, the migration fails and the new version exits at startup. Upgrade when no long-running queries or transactions are open on certificate_requests or its partitions. If startup reports a lock timeout, wait for the blocking transaction to finish and start the new version again.
* Rolling back deletes Infrastructure Management stacks other than "default" (`v0.167.29`): Rolling the database back to the previous version keeps each project's "default" stack and deletes every other stack with its state, runs and variables. Before rolling back, save the state of every stack not named "default" with the API. `GET /api/v1/iac/projects/{projectId}/stacks` lists each stack with its `currentStateVersionId`, and `GET /api/v1/iac/projects/{projectId}/stacks/{stackId}/state-versions/{stateVersionId}/raw` downloads that state file (needs the "read raw" state permission).

## 1.12.18
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.27` to `v0.167.28`.

Upgrade notes:
* Creating an active OIDC config checks SMTP (`v0.167.28`): POST /api/v1/sso/oidc/config with isActive true now returns a 400 when the instance can't send email, unless the organization turns on Skip email verification (trustSsoEmails in PATCH /api/v1/organization/sso-settings). The previous version created the config without checking. Before creating an active OIDC config through the API or Terraform, fix the instance's SMTP settings, or first set trustSsoEmails to true if you trust the email addresses your identity provider sends.

## 1.12.17
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.26` to `v0.167.27`.

Upgrade notes:
* Agent Vault projects without text variables can't add them (`v0.167.27`): POST /api/v1/agent-vault/variables returns a 400 for a text variable, global or personal, in an Agent Vault project that has no text variables yet. Projects that already have one keep working unchanged. Before upgrading, change scripts that create text variables in Agent Vault projects that have no text variables to set the value on each service's credential or in personal values instead. See https://infisical.com/docs/documentation/platform/agent-vault/moving-off-variables.
* Alert recipient lists drop deactivated and invited members (`v0.167.27`): The daily group exit cleanup now removes users whose organization membership is deactivated or not yet accepted from alert recipient lists; earlier versions kept them listed but sent them nothing. Reactivating a member does not add them back to any alert. No action required. After reactivating a member, add them back to the alerts they should receive.
* IP address SANs must be valid addresses (`v0.167.27`): Certificate requests, renewals and profile default SANs with an IP address SAN that isn't a valid IPv4 or IPv6 address, such as `2001:db8::99zz` or `fe80::1%eth0`, now fail with a 400 instead of being signed as a different address. Valid addresses are written in their standard form, so `010.000.000.001` is issued as `10.0.0.1`, as before. Send IP address SANs as plain IPv4 or IPv6 addresses, without zone IDs.
* Non-ASCII domain names in certificates are written in punycode (`v0.167.27`): Non-ASCII domain names in the DNS, email and URI SANs and domain components of a certificate request, or of a certificate being renewed, are now converted to punycode (xn--) before the policy check and issuance. A CSR with non-ASCII in those names, an email SAN with a non-ASCII username (including on renewal), and a request queued before the upgrade with a non-ASCII name now fail with an error asking for the ASCII form. Generate CSRs with internationalized domain names in punycode and use ASCII email usernames. Renew certificates whose email SANs have a non-ASCII username before they are due, replacing or removing that SAN in the renewal, since a renewal that keeps it fails; an internal CA or self-signed certificate whose private key Infisical holds can keep its key pair, and any other certificate needs a new key pair or a new CSR. Resubmit any queued request that fails this way.
* Approval-gated certificate requests need explicit algorithms (`v0.167.27`): Managed certificate requests that need approval are now refused at submission and at approval when the certificate policy restricts key or signature algorithms and the request neither sets nor implies the restricted one, as direct issuance already requires. Requests that submit a CSR are not affected. Pending requests without a restricted algorithm fail when they are approved. Send each algorithm the policy restricts (keyAlgorithm, signatureAlgorithm) in managed requests that need approval, then reject and resubmit pending requests that lack one.
* Certificate policy IP rules refuse CIDR notation (`v0.167.27`): Creating or updating a certificate policy with an IP address SAN rule in CIDR notation, such as `10.0.0.0/8`, now fails with a 422. Such rules never matched a subnet, so an allowed CIDR refused every IP SAN and a denied CIDR denied nothing; saved rules keep behaving that way. Replace CIDR values in certificate policy IP rules with addresses or wildcard patterns such as `10.0.0.*`, including in Terraform or scripts that manage policies, and check any denied CIDR you relied on.
* Certificate policy IP wildcard rules match the standard address spelling (`v0.167.27`): Wildcard IP address SAN rules now match the address in its standard compressed or fully expanded form, ignoring leading zeros only in octets and groups without a `*`, so `010.0.0.*` covers `10.0.0.1`, but `2001:db8::01*` keeps its padding and a rule written another way, such as `2001:db8:0::1*` or `::ffff:192.0.2.*`, no longer matches anything. An existing allowed or denied wildcard IP rule can therefore start or stop applying to requests and renewals. Before upgrading, rewrite wildcard IP rules in certificate policies, including in Terraform or scripts, in the standard compressed or fully expanded hex form (`2001:db8::1*` in place of `2001:db8:0::1*`), and check rules with leading zeros next to a `*`, using exact addresses for them.
* ACME, DigiCert and AD CS certificate authorities receive SANs with their type (`v0.167.27`): CSRs Infisical generates for DigiCert, AD CS and Azure AD CS certificate authorities now carry email, IP address, URI and UPN SANs as those types instead of as DNS names, and CSRs for ACME certificate authorities do the same for email, URI and UPN SANs (IP addresses were already sent as IP SANs). A certificate authority that doesn't support one of these types can now refuse requests it used to issue. DigiCert reads SANs only from its DNS list, which keeps IP addresses, so it can issue the certificate without the email, URI and UPN SANs and report no error. Before upgrading, check that profiles on these certificate authorities request only SAN types the certificate authority supports, and remove the others.
* Certificate policies check every subject value, in the form it is signed in (`v0.167.27`): A subject value with double quotes, backslash escapes or surrounding spaces is now checked against the certificate policy both as sent and as signed, and every value of a repeated subject attribute in a CSR is checked against the policy's allowed and denied values, including ones the internal CA used to drop. A request whose signed form or extra value the policy doesn't allow is now refused with a 400. If requests start failing, add the signed form the error names to the subject rule's allowed or required values, or, if a denied value matched it, change the subject value or narrow the denied pattern. Remove any extra subject value from the CSR.
* Microsoft Teams integration slugs are validated on create (`v0.167.27`): POST /api/v1/workflow-integrations/microsoft-teams refuses a slug longer than 64 characters or with anything but lowercase letters, numbers and hyphens, as renaming already did. Existing integrations keep their slugs. Change scripts that create Microsoft Teams integrations to send a slug in that format.

## 1.12.16
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.25` to `v0.167.26`.

Upgrade notes:
* Group member removal cleans up after it commits (`v0.167.26`): Removing a user or machine identity from a group (UI, API, SCIM or SSO group sync) now removes their leftover additional privileges, Agent Vault personal values, alert recipients and open PAM sessions a few seconds after the removal instead of in the same request. A member added back before that runs keeps their earlier privileges. No action required. Expect open PAM sessions of a removed member to end within seconds rather than immediately.

## 1.12.15
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.24` to `v0.167.25`.

## 1.12.14
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.23` to `v0.167.24`.

Upgrade notes:
* Certificate profile default SANs must meet the policy (`v0.167.24`): Creating or updating a certificate profile with defaults (`POST /api/v1/cert-manager/certificate-profiles` or `PATCH /api/v1/cert-manager/certificate-profiles/:id`) now returns a 400 when its default subject alternative names break its certificate policy's SAN rules. The UI resends a profile's defaults on every edit, so even an unrelated change to such a profile is refused. If a profile create or update is refused, change the profile's default SANs or the policy's SAN rules so the defaults are allowed.
* CSR requests are signed with the profile's default signature algorithm (`v0.167.24`): When a certificate profile on an internal CA has a default signature algorithm, certificates requested with a CSR (API, ACME, EST, SCEP, Microsoft autoenrollment) are now signed with that default instead of the algorithm the CSR was signed with, except on a CA whose AWS KMS key requires one algorithm. The request is refused when the CA's key cannot sign with that default or the certificate policy does not allow it. Before upgrading, check each certificate profile that has a default signature algorithm: the default must match its CA's key type (an RSA algorithm for an RSA key, an ECDSA algorithm for an EC key) and be allowed by its certificate policy. Change or remove the default on any profile that fails the check.
* Discovered certificate key algorithm names (`v0.167.24`): Discovered certificates now report keyAlgorithm with the same values as issued certificates, for example RSA_2048 and EC_prime256v1 instead of RSA-2048 and EC-P-256, and ML-DSA or SLH-DSA names instead of OIDs. A migration renames the stored values. Update API clients, scripts and saved inventory views that filter on the old keyAlgorithm values. Run each discovery job once after upgrading to fill in the signature algorithm of post-quantum certificates found before the upgrade.
* Larger disposable email blocklist (`v0.167.24`): The disposable email blocklist grew from about 3,500 to about 38,000 domains, so sign-up, OAuth account creation, email change, and user and admin invites now refuse addresses on many more free-mail domains. Major providers such as Gmail, Outlook, Yahoo, iCloud and Proton are not on it, and accounts that already exist keep signing in. No action required. If you invite users from a less common free-mail provider, check that an invite to one of their addresses still succeeds after upgrading.
* MCP_SERVER_URL proxies must keep the Host header (`v0.167.24`): If MCP_SERVER_URL is on a different host than SITE_URL and its proxy sends your SITE_URL's host as the Host header, MCP clients configured with MCP_SERVER_URL can't sign in, because Infisical now points requests on that host to SITE_URL/api/mcp. nginx sends that host by default when proxy_pass targets SITE_URL. Make the proxy for MCP_SERVER_URL forward the request's original Host header (in nginx, proxy_set_header Host $host;).
* PAM sessions recorded to the database stop at 10 GB (`v0.167.24`): A PAM session whose recording is stored in the Infisical database is terminated once its recording reaches 10 GB. Sessions recording to S3 or Azure Blob Storage are not affected. If single sessions can record more than 10 GB, configure S3 or Azure Blob Storage for recordings on their account templates before upgrading.
* PAM request input limits (`v0.167.24`): PAM routes now reject: account ports outside 1-65535, usernames or passwords over 256 characters, CA certificates over 256 KB (accounts and Active Directory discovery WinRM), more than 50 Windows hosts, S3 recording buckets over 63 characters or key prefixes over 512, access paths over 1024 characters, session or membership durations over 32 characters, more than 100 users or emails per bulk member add, and more than 100 approvers per policy step. Before upgrading, update scripts or Terraform that send PAM values over these limits.
* Profile custom extension defaults no longer apply on certificate renewal (`v0.167.24`): Certificate renewals through the v1 and deprecated v3 renewal APIs and automatic renewal no longer apply custom extension defaults or default criticality from the certificate profile, and POST /api/v1/cert-manager/certificates/:id/renew now requires a value for each entry in attributes.customExtensions. Pending renewal approvals captured before upgrading fail snapshot validation if their rebuilt custom extensions differ from the approved snapshot, and automatic renewals missing a policy-required OID fail until manually renewed. Finish pending renewal approvals before upgrading (or resubmit them afterward), manually renew any auto-renewed certificates missing a policy-required OID with the full attributes.customExtensions list, and pass value and critical explicitly in renewal API calls instead of relying on profile defaults.
* User sessions list is paginated (`v0.167.24`): GET /api/v2/users/me/sessions now returns an object with sessions and totalCount, where it returned a bare array, and returns 20 sessions per call unless limit (at most 100) and offset are passed. Update scripts that call this route to read the sessions field and to page with offset and limit.
* ADCS certificates issued during the rollout may skip auto-renewal (`v0.167.24`): While pods of the previous version still run, a certificate issued from a Microsoft ADCS or Azure ADCS profile through an Application enrollment with auto-renewal turned on can be issued without a renewal date, so it is not renewed automatically. After every pod runs the new version, find ADCS and Azure ADCS certificates issued during the rollout from an enrollment with auto-renewal on that have no renewal date, and set their auto-renewal in the certificate's renewal settings or renew them manually before they expire.
* AWS Private CA, Azure AD CS and Venafi TPP issuance during a rolling deploy (`v0.167.24`): During a rolling deploy, a pod still on the previous version can pick up an AWS Private CA, Azure AD CS or Venafi TPP issuance that is waiting for the CA and submit it again with a new key, so the request can fail or end with a certificate that does not match its key. Upgrade when no certificates from AWS Private CA, Azure AD CS or Venafi TPP CAs are being issued or are due for auto-renewal, and don't request new ones until every pod runs the new version. After the rollout, for any certificate from these CAs that failed during it, check the CA for an issued certificate before requesting it again.
* SAML group sync is turned off for providers other than Google (`v0.167.24`): SAML group membership mapping was only ever supported for Google SAML. A startup migration turns it off on SAML configurations that use another provider, and `PATCH /api/v1/sso/saml/config` now refuses to turn it on for them. No action required unless you turned on `enableGroupSync` through the API for another provider. In that case, manage group membership with SCIM after upgrading.
* Blocking wildcard certificates needs every pod upgraded (`v0.167.24`): Pods still running the previous version ignore a certificate policy's new "Allow wildcards in the common name and DNS SANs" setting and keep issuing wildcard certificates under a policy that blocks them, including after a rollback to that version. Turn the setting off only after every pod runs the new version. If you roll back, treat policies that block wildcards as allowing them until you upgrade again, and if you also restore the database or revert its migrations, which erases the setting, record which policies block wildcards before rolling back and turn the setting off on them again after upgrading.

## 1.12.13
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.22` to `v0.167.23`.

## 1.12.12
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.21` to `v0.167.22`.

Upgrade notes:
* Clearing ACME enrollment stops registered ACME accounts (`v0.167.22`): After ACME enrollment is disabled for an application's profile, registered ACME accounts get a 403 unauthorized problem on new orders, challenges and finalize. They can still download certificates already issued. Re-enable ACME enrollment on the profile for any ACME client that should keep ordering certificates.
* Revoking an ACME-issued certificate now revokes it at the ACME CA (`v0.167.22`): Revoking a certificate from an ACME certificate authority sends the revocation to the ACME server, and the certificate is marked Revoked only after the server accepts it. A refusal returns 400, an unreachable server or timeout returns 504, and a deleted ACME certificate can no longer be revoked through Infisical. Make sure each ACME certificate authority's directory URL and account still work. Revoke deleted ACME certificates directly at the ACME CA.
* Approval policies refuse steps that can never be approved (`v0.167.22`): Creating or updating a certificate request, PAM access or code signing policy through /api/v1/approval-policies/<type> returns 400 for a step with no approvers or more required approvals than distinct user approvers; steps with a group approver are allowed. Certificate revocation and deletion policies return the same 400 instead of a 422 validation error. Before resending a policy's steps, give each step enough approvers or lower its required approvals, and handle 400 instead of 422 for revocation and deletion policies.
* AWS ELB syncs fail when a listener refuses the certificate (`v0.167.22`): When an AWS Elastic Load Balancer listener refuses a certificate, for example because of a missing IAM permission, the certificate sync is marked failed with the listener and the AWS reason. The previous version reported success. After upgrading, check ELB certificate syncs for failures and grant the connection's IAM role elasticloadbalancing:AddListenerCertificates where it is missing.
* Another organization's alert or signer ID returns 404 (`v0.167.22`): Reading, updating or deleting an alert of any type under /api/v1/alerts/:alertId, and every /api/v1/cert-manager/signers/:signerId route, return 404 instead of 403 for an ID that belongs to another organization. Update clients that treat 403 as "exists in another organization" to handle 404 for those routes.
* ACME certificates revoked before the upgrade are still valid at the CA (`v0.167.22`): The previous version marked ACME-issued certificates as revoked in Infisical without contacting the ACME CA, so those certificates stay valid at the CA, and revoking them again in Infisical reports them as already revoked. After upgrading, revoke any ACME-issued certificate that Infisical shows as Revoked directly at its ACME CA if clients must stop trusting it.

## 1.12.11
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.20` to `v0.167.21`.

Upgrade notes:
* Approved certificate revocations recheck the requester (`v0.167.21`): When a certificate revocation request is approved, Infisical now revokes the certificate only if the user or machine identity that requested it still exists, can still access the organization, and still has a role in the certificate's Application that can revoke or request revocation. The previous version revoked the certificate whatever had happened to the requester. When the check fails the request still shows as approved and the certificate stays active, a `cert-revocation-failed` audit event is recorded, and the requester and approvers get a Certificate Revocation Failed notification. This also applies to requests that were pending before the upgrade. If you use certificate revocation approval policies, check pending revocation requests whose requester has since been removed from the Application or the organization, including deleted machine identities, and after upgrading have someone who can still request revocation request it again. Automation that requests revocations has to keep its identity and its Application role until the request is approved.
* Redfish app connections created on the previous version need a manual fix (`v0.167.21`): A startup migration rewrites stored HPE iLO app connections from `hpe-ilo` to `redfish`, and this version no longer reads the old value. Pods of the previous version still store new Redfish connections as `hpe-ilo`, so a Redfish connection created on one of them after the migration has run, during a rolling deploy or after a rollback, cannot be read once every pod is upgraded. Versions from before the HPE iLO to Redfish rename cannot read the migrated connections at all. Existing connections and HP iLO Local Account rotations keep working through a normal upgrade. Do not create Redfish app connections while pods of the previous version are still running. If one was created in that window, or after you roll back and upgrade again, run `UPDATE app_connections SET app = 'redfish' WHERE app = 'hpe-ilo';` against the database. Before rolling back to a version from before the rename, run `UPDATE app_connections SET app = 'hpe-ilo' WHERE app = 'redfish';`.

## 1.12.10
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.19` to `v0.167.20`.

Upgrade notes:
* HPE iLO app connection renamed to Redfish (`v0.167.20`): the `/api/v1/app-connections/hpe-ilo` endpoints are now `/api/v1/app-connections/redfish`, and API responses report `app` as `redfish` instead of `hpe-ilo`. Existing connections and HP iLO Local Account rotations keep working. Update API scripts that call the `hpe-ilo` endpoints or match `app: "hpe-ilo"` to use `redfish`.
* Secret scanning findings merge (`v0.167.20`): a startup migration merges findings for the same secret value across a project's repositories into one finding. Do not remove repositories or data sources from secret scanning while any pod still runs `v0.167.19`, including after a rollback to it: `v0.167.19` deletes a merged finding with the repository it names, along with its locations in other repositories. If the migration fails, retry the upgrade rather than staying on `v0.167.19`.

## 1.12.9
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.18` to `v0.167.19`.

Upgrade notes:
* Secret reference limits (`v0.167.19`): expanding a secret whose reference tree, counting references inside referenced secrets, exceeds 1,000 references or 10,485,760 characters now fails with a 400 `SecretReferenceExpansionTooLarge`, so reads, imports and syncs that include it fail. A secret sync now fails as a whole and leaves the destination unchanged when any one secret in it cannot be expanded. Creating a secret, or adding references to one, fails once its value holds more than 100 references, counting each repeat. Before upgrading, split secrets that hold or point to many references, and after upgrading, check secret syncs for "could not be expanded" errors.
* Secret comment and metadata limits (`v0.167.19`): the v3 and v4 secret create and update routes, single and batch, reject a `secretComment` over 10,000 characters and `secretMetadata` with more than 50 entries. Clients that resend an existing secret's unchanged fields are refused too, so shorten those comments and reduce that metadata before upgrading.
* Duplicate secret imports (`v0.167.19`): creating or repointing a secret import returns 409 when the folder already imports the same source environment and path with the same replication setting, including paths that differ only by a trailing slash. Change automation to reuse the existing import. Existing duplicates can stay.
* One active SSO method (`v0.167.19`): creating or activating a SAML, OIDC, or LDAP config returns 409 while another of them is active. To switch methods, prepare the replacement as inactive, deactivate the current method, then activate the replacement.
* LDAP config deletion (`v0.167.19`): `PATCH /api/v1/ldap/config` with empty `url`, `bindDN`, and `bindPass` no longer deletes the configuration and fails its connection test instead. Use `DELETE /api/v1/sso/ldap/config`, which needs the `delete` permission on LDAP. A startup migration grants it to every role that can edit LDAP.
* Project access justification (`v0.167.19`): `POST /api/v1/projects/:projectId/project-access` returns 400 for a Secrets Management project unless `comment` is a nonblank justification.

## 1.12.8
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.17` to `v0.167.18`.

Upgrade notes:
* Encryption key rollback (`v0.167.18`): Outside FIPS mode, encryption key rotation now generates a base64 256-bit ENCRYPTION_KEY instead of a 32-character key, and older versions cannot start with it. FIPS deployments are unaffected. If you may roll back to an older version, do not rotate ENCRYPTION_KEY after upgrading until you no longer need that option. After a rotation you can roll back only to a version whose Server Console Encryption page has a Generate New Key button, by setting ENCRYPTION_KEY back to the previous 32-character key while it is still kept. It stops being kept when you remove it, when you rotate again, or at the weekly cleanup after KMS_ROOT_KEY_RETENTION_DAYS (7 by default). Otherwise, rolling back needs a database backup taken before the rotation, restored with the key that was active when the backup was taken.
* Snowflake dynamic secrets reject PUT and GET (`v0.167.18`): Creation, renewal and revocation statements that start with PUT or GET (after any leading comments) are now refused, so every lease create, renew and revoke on such a dynamic secret fails. Before upgrading, move any PUT or GET file transfer out of your Snowflake dynamic secret statements and run it outside Infisical.

## 1.12.7
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.16` to `v0.167.17`.

Upgrade notes:
* SSO enforcement settings moved (`v0.167.17`): `PATCH /api/v1/organization/:organizationId` no longer applies `authEnforced`, `googleSsoAuthEnforced`, `bypassOrgAuthEnabled`, or `ssoMfaTrust`. It still returns 200, so automation that sets them leaves SSO unenforced without an error. Move it to `PATCH /api/v1/organization/sso-settings` with an organization-scoped token, and check each organization's settings with `GET /api/v1/organization/sso-settings` after upgrading.
* SSO configs require a verified email domain (`v0.167.17`): creating a SAML, OIDC, or LDAP config returns 400 until the organization has a verified email domain. Verify the domain first in setup automation.
* Email domain verification record (`v0.167.17`): email domain responses replace `verificationRecordName` and `verificationCode` with `verificationRecord` (`type`, `name`, `value`). `value` already includes the `infisical-domain-verification=` prefix, so publish it as returned.

## 1.12.6
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.15` to `v0.167.16`.

Upgrade notes:
* Instance setup token renamed (`v0.167.16`): `INITIAL_SETUP_ACTIVATION_TOKEN` is replaced by `INSTANCE_SETUP_TOKEN` and is no longer read, so an instance that hasn't created its first admin and still sets only the old variable accepts the first admin signup without a token. The new token must be 6 to 32 characters. Before upgrading such an instance, set `INSTANCE_SETUP_TOKEN` in the `infisical.kubeSecretRef` secret, remove the old variable, and change bootstrap automation to send `setupToken` instead of `activationToken`.
* Secret scanning notification recipients (`v0.167.16`): secret scanning notifications move to the shared alerting module and email project admins only. Commit authors who aren't project admins no longer get the secrets detected email, and in-app notifications stop. To keep notifying them, add them as recipients to each data source's alerts after upgrading.

## 1.12.5
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.14` to `v0.167.15`.

Upgrade notes:
* Organization selectedMfaMethod removed (`v0.167.15`): PATCH /api/v1/organization/:organizationId ignores selectedMfaMethod, and organization responses no longer return it. A request that sets enforceMfa to true with selectedMfaMethod keeps the organization's allowed methods, which default to email only, so it leaves email allowed or, without SMTP, fails with a 400 error. Before upgrading, change automation that sets selectedMfaMethod to send allowedMfaMethods (for example `["totp"]`) instead.
* Rollout: with the default `infisical.replicaCount: 2`, pods still running `v0.167.14` write the dropped `selectedMfaMethod` column when organization MFA settings change, so those changes fail until the rollout finishes. Don't change organization MFA settings until every pod runs `v0.167.15`.

## 1.12.4
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.13` to `v0.167.14`.

## 1.12.3
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.12` to `v0.167.13`.

## 1.12.2
Changes:
* Updated the default Infisical image (`appVersion`) from `v0.167.0` to `v0.167.12`.

Upgrade notes:
* Agent Vault session logs license (`v0.167.5`): Session logs in default storage (OBJECT_STORAGE_S3_*) now need a license that includes them, and existing licenses may not. Without one, instances stop recording them there and can't show existing ones, while external storage is unaffected. If you store session logs in default storage, confirm before upgrading that your license includes them, and replace offline license keys that don't.
* Proxied service creation disabled (`v0.167.5`): Creating a proxied service, including through POST /api/v1/proxied-services, now returns a 400 error as Agent Proxy moves to Agent Vault. Existing proxied services keep working and can still be edited or deleted. Move any automation that creates proxied services to Agent Vault before upgrading.
* AWS IAM dynamic secret IRSA setting (`v0.167.5`): AWS IAM dynamic secrets that use IRSA with the temporary credentials type now require KUBERNETES_AUTO_FETCH_SERVICE_ACCOUNT_TOKEN, as the IAM user type already did. With the default of false, creating, updating and leasing them fails. If you use these dynamic secrets, set KUBERNETES_AUTO_FETCH_SERVICE_ACCOUNT_TOKEN=true before upgrading, or move them to another authentication method.
* PKI certificate deletion keeps records (`v0.167.5`): Deleting a certificate, including through Certificate Cleanup, now keeps its record as Deleted, and the same certificate can't be imported again. Change automation that deletes and re-imports a certificate so it issues a new one.
* Legacy access approval system removed (`v0.167.8`): Infisical no longer reads the legacy access approval tables, so policies that the v0.166.9 migration left on the legacy system are not listed or enforced, and their requests can't be reviewed. Before upgrading, search the logs from your v0.166.9 or later upgrade for "migrate-access-approval-policies-to-global: policy not migrated" and recreate any policy listed there.
* Audit log reads need a license (`v0.167.8`): GET /api/v1/organization/audit-logs and the deprecated project audit logs route now return a 400 error when the license doesn't include audit logs, which is the default without a license. Logs are still recorded. If you read audit logs through the API, confirm before upgrading that your license includes them.

## 1.12.1
Changes:
* `infisical.image.tag` now defaults to `""`, which uses the chart's `appVersion`. Each chart release sets `appVersion` to the Infisical release it ships, so the default image no longer has to be bumped by hand. Setting `infisical.image.tag` still pins a specific version.

## 1.12.0
Changes:
* Added `infisical.rolloutOnEveryRender` (default `true`) to control the `updatedAt` annotation on the Infisical Deployment and pod template. The annotation is set to the render time, so every `helm upgrade`, and every Argo CD or Flux sync, rolls all pods even when nothing changed, and GitOps tools show the release as permanently out of sync. Set it to `false` to keep the pod spec stable between renders. After changing the `infisical.kubeSecretRef` secret, restart the pods with `kubectl rollout restart`.
* Fixed the `updatedAt` date format, which printed the month in place of the day of the month.
* Backwards compatible. The default keeps the current behavior, including for releases upgraded with `--reuse-values`, where the new key is unset. Only an explicit `false` turns the annotation off, and doing so triggers a one-time pod rollout.
* Fixed the `infisical.redisConnectionString` helper in `_helpers.tpl` to use the resolved Redis service name instead of the hardcoded `redis-master`. Installations that set `redis.fullnameOverride` now get the correct `REDIS_URL`.

## 1.11.1 (October 22, 2026)
Changes:
* Updated the default `infisical.image.tag` value from `v0.158.0` to `v0.167.0`.
* Updated the default `infisical.autoBootstrap.image.tag` value from `0.41.86` to `0.44.6`.

Upgrade notes:

Upgrading on default values moves Infisical from `v0.158.0` to `v0.167.0`, across releases with breaking changes. The full list, with the action for each, is in `upgrade-impact/data/releases/` (`v0.159.19` through `v0.167.0`). Act on these before you upgrade:
* Org identity credentials (`v0.166.6`): revoking auth, and creating, reading or deleting tokens and client secrets on org identities, now checks only the specific identity action. In orgs on the legacy privilege system, roles without that action, including the built-in Member role, get 403. Give users and machine identities that manage identity credentials a role with the `edit-auth`, `revoke-auth`, `create-token`, `get-token` and `delete-token` identity actions they need.
* Identity auth TLS (`v0.159.24`): TLS is now verified for the OIDC issuer and JWT JWKS URL that identity auth calls. If either uses a self-signed or internal CA, add the issuing CA certificate to that auth method's configuration. Kubernetes auth is different: methods that had no CA certificate stored keep TLS verification disabled after the upgrade. To turn it on, add the Kubernetes API server's issuing CA certificate to the method and set `verifyTlsCertificate` to `true`.
* Removed APIs and fields: the upgrade-path endpoints are removed (`v0.159.19`), native integrations can no longer be created (`v0.162.22`; existing integrations keep working, so move creation to Secret Syncs), and the super-admin `trustSamlEmails` and `trustOidcEmails` fields are dropped (`v0.163.0`). Update any tooling that uses them.
* Rollout: with the default `infisical.replicaCount: 2`, the Deployment replaces pods one at a time, so pods still running `v0.158.0` keep serving requests after the first new pod has migrated the database. The `v0.166.5` notes ask for all pods to roll out together. To avoid running mixed versions, scale the Deployment to 0 before `helm upgrade`, which means downtime until the new pod is ready.
* Rollback: back up the database before upgrading. After the migrations run, a `v0.158.0` pod refuses to start against the database, so `helm rollback` alone does not restore the old version.
* Bootstrap token (`v0.159.26`): upgrading from Infisical `v0.159.25` or older invalidates the root identity token that the bootstrap Job stored in `infisical.autoBootstrap.secretDestination.name` (`infisical-bootstrap-secret` by default). Infisical `v0.159.26` and newer reject access tokens that have no expiry once `LEGACY_IDENTITY_ACCESS_TOKEN_EXPIRATION_ENFORCED_AT` (default `2026-05-04`) plus `MAX_MACHINE_IDENTITY_TOKEN_AGE` (default `90d`) has passed, and the bootstrap Job runs only on install, so the upgrade does not replace the token. After upgrading, create a new access token for the instance admin identity and update anything that reads the bootstrap secret. To keep the old token working for another 90 days while you do that, set `LEGACY_IDENTITY_ACCESS_TOKEN_EXPIRATION_ENFORCED_AT` to the upgrade date through `infisical.extraEnv`.

## 1.11.0 (September 17, 2026)
Changes:
* `infisical.autoBootstrap.secretDestination.namespace` now defaults to `""` instead of the literal `"default"`. Helm's `default` function only substitutes on an empty value, so the non-empty `"default"` meant the template's documented fall back to the release namespace never applied. Every install that left this key alone wrote the root identity token to the `default` namespace and created the bootstrap Role and RoleBinding there, and the bootstrap Job still reported success. Fresh installs now place the secret and its RBAC in the release namespace.
* To keep writing the secret to the `default` namespace, set `infisical.autoBootstrap.secretDestination.namespace: "default"` explicitly before upgrading.
* **The new default applies to future bootstrap runs only, and upgrading does not move an existing secret.** The bootstrap Job is a `post-install` hook, and an instance can be bootstrapped only once, so the Job neither re-runs on upgrade nor can reissue the token. The upgrade relocates only the Role and RoleBinding, leaving `default/infisical-bootstrap-secret` behind with a valid instance admin token in a namespace the chart no longer manages, while automation looks for it in the release namespace. Treat that leftover token as exposed. See [Migrating from chart versions before 1.11.0](https://infisical.com/docs/self-hosting/guides/automated-bootstrapping) for the `kubectl` steps to copy the secret across, delete the original, and rotate the credentials.

## 1.10.0 (July 3, 2026)
Changes:
* Added configurable `securityContext` via `infisical.podSecurityContext` and `infisical.containerSecurityContext`, with secure defaults so the Infisical Deployment and the auto-bootstrap Job run under the Kubernetes Pod Security "restricted" standard out of the box.
* All hardening required by `restricted` lives in `containerSecurityContext`, so it applies only to Infisical's own containers. `podSecurityContext` sets just `fsGroup: 1001`, so your `extraContainers` and `extraInitContainers` keep their original user and are not forced to UID 1001.
* `readOnlyRootFilesystem` stays `false` by default since the app writes temporary files. To enable it, mount `emptyDir` volumes for writable paths like `/tmp` via `infisical.extraVolumes` and `infisical.extraVolumeMounts`.
* The bundled `ingress-nginx` subchart is not `restricted`-compliant by default. To run the whole release under `restricted`, disable it, move it to another namespace, or add your own restricted-safe controller overrides.
* Backwards compatible. Upgrading triggers a one-time pod rollout. Set either key to `null` to omit its security context block.

## 1.9.0 (May 28, 2026)
Changes:
* Added support for sidecar containers via `infisical.extraContainers`, enabling use cases like HSM PKCS#11 client sidecars (e.g., Entrust nShield).
* Added support for init containers via `infisical.extraInitContainers`.
* Documented `infisical.extraVolumes` and `infisical.extraVolumeMounts` in `values.yaml` with usage examples.

## 1.8.0 (April 6, 2026)
Changes:
* The bundled ingress-nginx controller now uses a dedicated IngressClass name (`infisical-nginx`) instead of the common `nginx` class. This prevents the bundled controller from unintentionally picking up other Ingress resources in your cluster, and avoids conflicts with existing ingress controllers.
* If you use the bundled ingress-nginx (`ingress.nginx.enabled: true`), no action is needed — both the controller and Infisical's Ingress resource update together on upgrade.
* If you bring your own ingress controller (`ingress.nginx.enabled: false`), no action is needed — the Ingress resource will continue to default to the `nginx` class.
* If you had previously set `ingress.ingressClassName` to a custom value in your values file, your override will continue to take effect.

## 1.7.3 (March 7, 2026)
Changes:
* Added support for extra environment variables via `infisical.extraEnv`. This allows setting environment variables like `NODE_EXTRA_CA_CERTS` directly through Helm values without manually editing the deployment manifest.
* Updated the default `infisical.image.tag` value to `v0.158.0`.

## 1.7.2 (October 20, 2025)
Changes:
* Updated the default `infisical.image.tag` value to `v0.151.0`.
* `autoDatabaseSchemaMigration` has been fully removed as all newer versions of Infisical automatically run migrations as apart of the startup process.

## 1.7.1 (October 10, 2025)

Changes:
* Fixed using `extraVolumes` and `extraVolumeMounts` for when Infisical auto migration enabled
    * Previously the custom volumes and custom volume mounts would only be added to the infisical core pods, but not the migration pod.

## 1.7.0 (September 30, 2025)

Changes:
* Moved PostgreSQL and Redis helm dependencies to OCI Bitnami charts
* Moved default Postgres and Redis repositories to `mirror.gcr.io/postgresql|redis`


## 1.6.1 (July 3, 2025)

Changes:
* Added support for `topologySpreadConstraints` configuration in Helm chart for the Infisical deployment

Features:
* `topologySpreadConstraints`: Configure pod distribution across availability zones and nodes for high availability

## 1.5.0 (March 26, 2025)

Changes:
* Added support for Kubernetes pod scheduling customization via `nodeSelector` and `tolerations`

Features:
* `nodeSelector`: Configure pod placement on nodes with specific labels
* `tolerations`: Enable pods to schedule on tainted nodes

## 1.4.1 (March 19, 2025)

Changes:
* Added support for supplying extra volume mounts and volumes via `infisical.extraVolumeMounts` and `infisical.extraVolumes`

## 1.4.0 (November 06, 2024)

Changes:
* Chart is now fully documented 
* New fields introduced: `infisical.databaseSchemaMigrationJob.image` and `infisical.serviceAccount`

Features:

* Added support for auto creating service account with required permissions via `infisical.serviceAccount.create`

## 1.3.0 (October 28, 2024)

Changes:
* Fixed issue causing database migration to not run in non `default` namespace

Features:

* Added support for supplying Postgres secret as K8s secret via `postgresql.useExistingPostgresSecret`
* Support overriding init container image via `infisical.databaseSchemaMigrationInitContainer`
