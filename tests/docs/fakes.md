# Fakes

Read this before using or adding a fake, an App Connection, or mail.

## How interception works

- Infisical has no access to the real internet. Every hostname resolves to fakenet, which
  answers as that service or refuses with a 501 naming the URL.
- A fake is a working implementation holding real state, so tests assert on what the
  destination holds, not on which requests were sent.
- State is isolated by credential. Each App Connection invents a unique one, so parallel
  tenants never share fake state.

## Driving a fake

```go
conn := fixture.NewAppConnection(t, tn, fixture.GitHubPATAppConnection)
gh := github.Open(t, conn.FakenetAdmin(t), conn.Nonce())

gh.Seed(t, github.RepoSecret("acme/app", "UNMANAGED", "keep")) // state before the action
gh.Repo(t, "acme/app").Secrets                                 // state now
gh.Fail(t, "PUT", "/repos/*", 500, fakenet.Times(1))           // inject a failure
gh.Fail(t, "GET", "/user", 0, fakenet.Hangup())                // drop the connection instead
gh.Received(t, "GET", "/user")                                 // count calls
```

`github.Open` returns the fake's `ControlPlane`: the test's handle on one account's
state. Seed only what the test needs; extra state can hide a call that should not happen.

## Fake events

Fakes publish fake events when their state changes. These are harness signals, unrelated
to the backend's event outbox.

```go
mark := gh.Mark(t)
// ... delete a secret and trigger a sync ...

gh.ExpectEvent[github.SecretDeleted](t, func(e github.SecretDeleted) bool {
	return e.SecretName == "DROP"
}, fakenet.Since(mark))

gh.ExpectNoEvent[github.SecretCreated](t, nil) // waits 3s by default
```

- Events that already happened count, so waiting after a blocking call works.
- Each event satisfies one `ExpectEvent`; expecting a thing twice needs two occurrences.
- Order is checked only when asked, with `Mark` and `Since`.
- Assert absence with `ExpectNoEvent`, never with an immediate state read.

Mail uses the same mechanism:

```go
msg := tn.Mail(t).Expect(t, tn.Email("alice"), smtp.Subject("invitation"))
token, err := mail.Param(msg, "token")
```

## App Connections

```go
conn := fixture.NewAppConnection(t, tn, fixture.GitHubPATAppConnection)
```

Anything built on a connection, such as a secret sync, takes the `*AppConnection`.

A test about creating the connection itself calls the route through the generated client,
not the fixture. See `suites/appconnections/github_test.go`.

### Adding an App Connection kind

A fake is the external service; a kind is how one Infisical resource connects to it.

1. Add `fixture/appconnection_<app>.go` declaring an `AppConnectionKind` named after the
   app, auth method, and resource: `GitHubPATAppConnection`.
2. Take the host from the fake (`github.Service.Host()`); never write it twice.
3. For a vendor-hosted API, the host must be the one the client calls by default.
   Pointing a configurable base URL at fakenet proves the fake works and nothing about
   interception. A customer-hosted service, such as an appliance, has no default host:
   pass the fake's fixed `.test` name through the connection's normal host setting (see
   the [appliance table](#certificate-manager)).

A different resource on the same service, such as a dynamic secret, gets its own kind
type in its product's fixture package and reuses the fake.

## Adding a fake

One package under `fakes/<provider>/`:

1. A state struct shaped like the service, not like our code.
2. `ServeHTTP`, routing with Go 1.22 patterns
   (`PUT /repos/{owner}/{repo}/actions/secrets/{name}`).
3. `Host`, `Scope`, and `New`: the hostname, how to read the credential from a request,
   and an empty state.
4. Register it in `cmd/fakenet/main.go`.

`fakenet.Scope[S]` gives the test side `State`, `Seed`, `Fail`, `Calls`, and cleanup. The
state struct is shared by both sides, so a renamed field is a compile error.

- One fake per external provider, never per feature.
- Model the service faithfully: real pagination, error shapes, and crypto.
- A fake is an `http.Handler`; develop it in-process without Docker
  (`fakes/github/fake_test.go`).
- Publish a fake event wherever state changes. Name it
  `<provider>.<resource>-<past-tense verb>`:

```go
type SecretDeleted struct{ SecretDetail }
func (SecretDeleted) EventName() string { return "github.secret-deleted" }
```

## License Server billing

The `license` fake also answers the cloud billing endpoints the billing portal calls, per
organization (`/v1/organizations/{orgId}/...`). Open the root org's scope with
`fixture.LicenseServer(t, tn, tn.OrgID)`. State is JSON, so a test seeds it before the action
and reads it back after.

| Endpoint | Answers |
|---|---|
| `GET /products` | the seeded `Catalog`; empty until seeded |
| `GET /subscription` | the seeded `Subscription`; 404 (no subscription) until seeded |
| `GET /billing/profile` | the seeded `Profile`; 404 until seeded |
| `GET /billing/trials` | the seeded `Trials`; none until seeded |
| `POST /billing/portal-session`, `POST /subscription/preview`, `POST /subscription/products`, `DELETE /subscription/products/{id}`, `POST /subscription/upgrade`, `PUT /subscription/commitments`, `POST /billing/trial`, `POST /billing/trial/cancel`, `POST /subscription/trials/confirm-payment` | the scripted `Reply` for the operation (`license.OpBuy`, `OpUpgrade`, ...), else a success |

```go
ls := fixture.LicenseServer(t, tn, tn.OrgID)
ls.Seed(t, license.SeedBilling(license.BillingState{
	Catalog: &license.Catalog{Products: []license.CatalogProduct{
		license.SelfServeProduct("secret-manager", "Secrets Management",
			license.PerResourceDimension("identities", "Identities", "identity")),
	}},
	Results: map[license.Op]license.Reply{license.OpBuy: license.CheckoutCreated("https://checkout.test/s")},
}))

ls.State(t).RequestsFor(license.OpBuy)[0].Body["declaredUsage"] // what the instance sent
ls.Fail(t, "GET", "/v1/organizations/"+tn.OrgID.String()+"/subscription", 503) // a failure per endpoint
```

- A seed fragment sets only the billing fields it carries. A `BillingSeed` leaves the plan
  alone, and seeding a `Plan` leaves billing alone.
- `Results` is sticky: an operation keeps answering what was scripted until another seed
  replaces it. `license.AwaitingCard` is the real server's 402. A refusal with a body the
  instance parses (`details.code`) is `Fail` with `fakenet.Body`.
- `Requests` records only the mutations that reached the fake with their JSON bodies. A
  request an injected failure refused is in `Calls`, never in `Requests`, so an empty
  `RequestsFor(op)` proves the instance never forwarded the change.
- Nothing is derived: a bought product does not appear in the subscription unless the test
  seeds it. `SelfServeProduct` builds a free plan plus a paid `pro` plan priced per unit
  monthly and annually; `MeteredDimension` is a dimension the License Server classifies as
  metered while sending the price without a kind.

## Identity providers

The test plays the workload or the person and holds the credential; the fake plays the
provider that checks it.

| Fake | Host | Scope | Used by |
|---|---|---|---|
| `oidcidp` | `idp.oidc.test/<scope>` | path | OIDC SSO; machine identity OIDC, JWT (jwks) and SPIFFE (`TrustKey` publishes a key the test signs with) |
| `oauth` | `www.googleapis.com`, `github.com`, `gitlab.com` | authorization code, which is also the access token | Google, GitHub, GitLab login; GCP service account certificates |
| `kubernetes` | `api.kubernetes.test` | reviewer JWT, or the service account token a PAM account holds | machine identity Kubernetes auth (TokenReview); PAM Kubernetes accounts (`GET /api` answers 200 for a token minted with `kubernetes.APIToken`, 401 otherwise) |
| `aws` | `sts.amazonaws.com`, `sts.us-east-1.amazonaws.com`, `kms.us-east-1.amazonaws.com` | access key id | AWS IAM auth (JSON when asked); AWS external KMS with assume role (`SeedRole` trust policies enforce `sts:ExternalId`) |
| `azure` | `login.microsoftonline.com/<tenant>` | tenant id | Azure auth signing keys; PAM Azure CLI accounts and Azure Key Vault external KMS keys, which sign in with a client secret (a secret registered with `RegisterSecret` is checked and a wrong one gets Entra's `AADSTS7000215` body, trace lines included; an unregistered client accepts any secret; `SecretGrants` holds the scope each grant asked for) |
| `gcp` | `sts.googleapis.com`, `iamcredentials.googleapis.com` | workload identity pool id (from the STS audience, then the federated token) | GCP App Connection workload identity federation; verifies Infisical's token against the org's real JWKS, which it fetches at exchange time through the provider's `DialOrigin` |
| `alicloud` | `sts.aliyuncs.com` | access key id | Alibaba Cloud auth (checks the signature) |
| `oci` | `identity.us-ashburn-1.oraclecloud.com` | signature key id | OCI auth (checks the signature) |
| `ldap` | LDAP on port 389, any name | `dc=<scope>,dc=ldap,dc=test`, or `<scope>.ldap.test` for a user principal name | LDAP SSO and machine identity LDAP auth; PAM Windows AD accounts and AD discovery (UPN binds, base64-seeded binary attributes such as `objectGUID`, paged searches) |

LDAP is not HTTP: fakenet serves it on its own listener and finds the directory by the
DN of each bind or search, or by the domain of a `user@<scope>.ldap.test` bind, which
authenticates against the entry whose `userPrincipalName` matches. Seed it through the
admin API like any other fake.

## DNS records

Every A query resolves to fakenet. A product that proves domain ownership reads a TXT
record, so publish it first; it is removed when the test ends.

```go
fakenet.SetTXT(t, fixture.FakenetAdmin(t, tn), "_infisical-verification.acme.test", "value")
```

DNS provider fakes (`cloudflare`, `dnsmadeeasy`, `powerdns`, `ultradns`, Route 53 in `aws`, Azure DNS in `azure` and Cloud DNS in `oauth`) serve the TXT records created through
their APIs the same way, through `Emitter.SetTXT`, as the provider's nameservers would.

Route 53 also serves the TXT records a test seeds in a hosted zone. Seed the zone and its
record together through the account's `Route53` scope, with the value in quotes as Route 53
stores it:

```go
zone := "z" + id.Short() + ".acme.test"
cp.Route53.Seed(t, map[string]any{"zones": map[string]any{"Z1": map[string]any{
	"name":    zone,
	"records": []map[string]any{{"name": "_acme-challenge." + zone, "type": "TXT", "values": []string{`"token"`}}},
}}})
```

Reseeding the zone without the record withdraws it, and so does the end of the test. DNS
names are shared by every account, so generate the zone per test as above. A removal
leaves the name alone only if another account has since written different values to it;
two tests that publish the same name and values remove each other's answer.

## TLS certificates

fakenet answers TLS on port 443 for every name with a certificate it mints for that
name. A product that reads what a server presents, such as certificate discovery, can be
shown a certificate the test chose instead, until the test ends. The override is keyed by
hostname alone on the one listener every test shares, so generate the name per test and
use it for the certificate, the override, and what the product scans:

```go
name := "www-" + id.Short() + ".acme.test"
fakenet.ServeCertificate(t, fixture.FakenetAdmin(t, tn), name, certPEM, keyPEM)
```

fakenet also listens on port `fakenet.StallPort` for every name. It accepts TCP
connections and never answers, for a test that needs a client to wait out its own timeout,
such as a discovery scan kept running. Point the product at `<name>:<fakenet.StallPort>`.
fakenet closes a connection after 30 seconds, so the client's timeout must be shorter, and
it holds at most 64 at once: a connection past that is closed as soon as it is accepted.

## Certificate Manager

| Fake | Host | Scope | Used by |
|---|---|---|---|
| `website` | every name under `web.test`, over plain HTTP on port 80 | the label left of `web.test` | ACME HTTP-01: the web server behind a name the test makes up (`website.Name(scope, "www")`) |
| `acmeca` | `acme.ca.test/<scope>` | path | the upstream CA an ACME CA in Infisical orders from; verifies JWS, nonces and CSR names, validates DNS-01 against the TXT records the DNS provider fakes publish, and records every order placed (`Orders`) and revocations by the ordering account (`Issued[].RevokedAt`) |
| `cloudflare` | `api.cloudflare.com` | bearer API token | Cloudflare App Connections, DNS-01 records, and custom certificate syncs (paged list, upload, in-place update, delete) |
| `dnsmadeeasy` | `api.dnsmadeeasy.com` | `x-dnsme-apiKey`, with the HMAC checked | DNS Made Easy App Connections and DNS-01 records |
| `powerdns` | `api.powerdns.test`, passed as the connection's API URL | `X-API-Key`, refused until seeded with `WithKeyAccepted` | PowerDNS App Connections and DNS-01 records: zones, RRsets read by name and type, and PATCH changes refused with the server's 422 messages (unquoted TXT, out of zone, not canonical) |
| `ultradns` | `api.ultradns.com` | username of the password grant, then the token it issued | UltraDNS App Connections and DNS-01 records: the password grant, `/v3/zones`, and TXT RRsets created, replaced and deleted |
| `digicert` | `www.digicert.com` | `X-DC-DEVKEY` API key | DigiCert CAs: orders issue at once for names under a domain the account validated, otherwise wait for the DCV TXT record and a validation trigger; checks the product, `dns_names` and `dcv_method`, and puts the order's names on the certificate. Renewals (`RenewalIneligible`), reissues (held while a name's validation lapsed, `WithoutValidatedDomain`), reissue cancellation, certificate and order revocation, organization validations, the status-changes feed, orders issued in CertCentral for a test to import (`WithIssuedOrder`), and upstream revocations a poller finds (`RevokeOrder`) |
| `godaddy` | `api.godaddy.com` | API key of the `sso-key` header | GoDaddy CAs: certificates issue once domain control is proven and validation is triggered; renewal under the same id only from 60 days before to 30 days after expiry (`WithValidityDays` issues short-lived certificates to be inside it), and revocation |
| `venafitpp` | `tpp.venafi.test/<scope>` | path; the user is checked against `venafitpp.Password` | Venafi TPP CAs: OAuth tokens, requests under a policy folder (a request for an existing object re-enrolls it, counted in `Requests`), a retrieve that answers 202 once before the certificate, token revocation |
| `venaficloud` | `api.venafi.cloud` | `tppl-api-key` API key | Venafi TLS Protect Cloud: an intermediate CA signed through the CA's signing configuration; applications and issuing templates (`WithApplication`), requests issued as submitted, certificate contents |
| `aws` | `acm`, `acm-pca` and `elasticloadbalancing` in `us-east-1`; `route53.amazonaws.com` | access key id | AWS Private CA (`SeedPrivateCA`; revocation by serial; passthrough templates copy the CSR's extended key usages; `HoldPrivateCertificates` keeps issued certificates in progress until `ReleasePrivateCertificates`), ACM Public CA (renewal in place, revocation; a requested certificate reports its validation CNAME and by default is issued when requested, so the first status check already sees it `ISSUED` and ACM's 60 second retry never runs, but exports only once Route 53 serves that CNAME; `HoldACMValidation` keeps it in `PENDING_VALIDATION` until `ReleaseACMValidation` marks it issued, and Infisical's next retry picks up the issued certificate), ACM and Secrets Manager certificate syncs, ELB certificate syncs (`SeedListener`; certificates added to and removed from a listener's list, never its default), Route 53 DNS-01 and validation records (`SeedHostedZone`; TXT records served through `Emitter.SetTXT`) |
| `azureadcs` | `certsrv.adcs.test/<scope>` | path; NTLMv2 checked against `azureadcs.Password` | Azure AD CS CAs: web enrollment through `certfnsh.asp` and `certnew.cer` (`ReqID=CACert` serves the CA), denying templates the CA does not publish, listing templates on `certrqxt.asp`, and signing intermediates under CA templates (`WithCATemplates`) |
| `azure` | `*.vault.azure.net`, `management.azure.com` | client id the tenant's token names (`fixture.AzureClientID`, or the client id a test gave an external KMS) | Azure Key Vault certificate syncs: PEM imports with their key, versions, soft-deleted names. Azure Key Vault external KMS keys: RSA keys read, wrapped and unwrapped with real RSA-OAEP-256 (`WithVaultKey`). A request that names no version uses the newest (`RotateVaultKey`) and a ciphertext opens only with the version that wrapped it; a disabled version refuses both operations with Azure's `KeyDisabled` (`DisableVaultKeyVersion`) and an expired one only the wrap, with `KeyExpired` (`ExpireVaultKeyVersion`); `DenyVaultAction` and `AllowVaultAction` take a data action (`VaultKeysUnwrap`) out of the client's role and give it back, and `CopyVaultKey` is a key restored into another vault. `VaultKeyWrapped` and `VaultKeyUnwrapped` name the version used. `keyvault_keys.go` lists what was confirmed against a real vault, what is modelled from Microsoft's documentation only (the `ForbiddenByRbac` refusal) and what is not modelled (`key_ops` narrowing, activation dates, the firewall, throttling). Azure DNS App Connections and DNS-01 records (`azure.OpenDNS`): zones a subscription lists, TXT record sets |
| `chef` | `api.chef.io` | `X-Ops-UserId`, with the request signature checked | Chef certificate syncs: data bag items |
| `imperva` | `my.imperva.com`, `api.imperva.com` | `x-API-Id`, with the key checked | Imperva certificate syncs: a site's custom certificate per key type |
| `snowflake` | `<account>.snowflakecomputing.com` | the account label | PAM Snowflake accounts, dialed by the gateway: password and programmatic access token logins (`AddUser`), a statement, logout; records each statement (`Statements`) |
| `oauth` | `www.googleapis.com` (the instance's JWT grant), `iamcredentials.googleapis.com`, `certificatemanager.googleapis.com`, `dns.googleapis.com` | impersonated service account email (`fixture.GCPServiceAccountEmail`) | GCP Certificate Manager syncs: impersonation, certificates (deletion refused while a certificate map entry points at one), certificate maps (`SeedGCPCertificateMap`) and their entries, long-running operations done once polled. Google Cloud DNS DNS-01 records: managed zones (`SeedGCPManagedZone`), record sets, and changes applied atomically (409 when an addition exists, 412 when a deletion does not match) |

The GCP sync needs the instance's own service account, so the shared stack sets
`INF_APP_CONNECTION_GCP_SERVICE_ACCOUNT_CREDENTIAL`. That also configures GCP dynamic
secrets and PAM GCP on every shared suite. A test of their response when it is missing
needs an isolated harness with
`harness.WithInfisicalEnv("INF_APP_CONNECTION_GCP_SERVICE_ACCOUNT_CREDENTIAL", "")`.

A host registered as `*.<domain>` answers for every name under it; an exact host wins.

The PAM gateway containers `fixture/pam` starts resolve through fakenet and trust its CA, so a
service the gateway dials for an account, such as Snowflake, reaches its fake too.

Appliances the customer hosts have no real hostname, so each fake answers on one fixed
`.test` name on port 443, and the connection's username, whose password the fake derives
(`<fake>.Password`), is the scope.

| Fake | Host | Scope | Used by |
|---|---|---|---|
| `f5bigip` | `bigip.f5.test` | username, then the `X-F5-Auth-Token` it issued | F5 BIG-IP certificate syncs: file uploads, `ssl-cert` and `ssl-key` installs, Client SSL profiles that use them, config saves |
| `kemp` | `loadmaster.kemp.test` | basic auth username | Kemp LoadMaster certificate syncs: certificates, the intermediate store, and the certificates each Virtual Service serves |
| `netscaler` | `adc.netscaler.test` | username, then the `NITRO_AUTH_TOKEN` cookie it issued | NetScaler certificate syncs: file uploads, certkeys, their SSL vserver bindings, config saves |
| `nutanix` | `prism.nutanix.test` | basic auth username or `X-ntnx-api-key` | Nutanix Prism Central certificate syncs: the cluster certificate, replaced only with the current ETag |
| `panos` | `firewall.panos.test` | username, then the `X-PAN-KEY` it issued | Palo Alto Networks certificate syncs: keygen, imports, SSL/TLS service profiles, commits, deletes refused while a profile presents the certificate (`WithCertificate`), and an import refusal (`RefuseImports`), since every call shares `/api/` and `Fail` cannot single imports out |
| `linuxserver` | SSH on port 22, any name (`ssh.linux.test` in connections) | SSH username | Linux Server certificate syncs: password logins, an SFTP filesystem (`WithDirectories`) that reports a missing directory with the `no such file` status text OpenSSH sends, and the `chown` command; anything else exits 127 |

Like LDAP, `linuxserver` is not HTTP: fakenet serves it on its own listener and finds the
host by the username of each login. Seed and read it through the admin API.

## Workflow integrations

| Fake | Host | Scope | Used by |
|---|---|---|---|
| `slack` | `slack.com` | OAuth code on `oauth.v2.access`, then the bot token it is redeemed into (`xoxb-<code>`) | Slack workflow integration: `slack.NewWorkspace` mints a workspace and its code, the test hands the code to Infisical's `oauth_redirect` callback, and `Messages` holds what `chat.postMessage` accepted. `conversations.list` pages by cursor (`WithPageSize` caps a page); `chat.postMessage` answers Slack's `channel_not_found`, `is_archived` and `not_in_channel` (a private channel the bot has not joined) with HTTP 200. Seeded members (`slack.WithUsers`) answer `users.info` and `users.lookupByEmail`; `conversations.open` opens a DM (`slack.DirectMessageChannel`) that `chat.postMessage`, threaded replies and `chat.update` then work in, and `views.open` / `views.update` keep each modal's last view (`ControlPlane.View`). `slack.WithGrantedScopes` installs with fewer scopes than Infisical asks for. The app credentials are `slack.ClientID` and `slack.ClientSecret`, which the shared stack sets as `WORKFLOW_SLACK_CLIENT_ID` and `WORKFLOW_SLACK_CLIENT_SECRET`. A code works once, and a code or token no test seeded gets `invalid_code` or `invalid_auth` |
| `azure` | `login.microsoftonline.com/<tenant>`, for Teams: the token endpoint | tenant id in the path (`botframework.com` for the bot token) | Microsoft Teams integration: Graph tokens are JWTs whose `tid` is the tenant (`WithCode` makes a code issue another tenant's token, `WithAppTenant` the application's own, `WithConsentRequired` answers `AADSTS65001`); the bot token names the app by its client id |
| `azure` | `graph.microsoft.com` | the `tid` of the Graph token | Teams app catalog, teams, installed apps and channels (`WithApp`, `WithTeam`; `WithPageSize` serves lists through `@odata.nextLink`), opened with `azure.OpenGraph` |
| `azure` | `smba.trafficmanager.net` | the `appid` of the bot token, which is the app's client id | Teams channel cards: every activity the app posted (`azure.OpenBot(...).ActivitiesIn(conversationID)`). Every stack boots with one Teams app (`azure.TeamsAppID`, which the bootstrap writes to the admin config), so it serves every tenant on the stack and a test tells its posts apart by the channel ids it made up |

Both Teams token endpoints answer for whatever client id and secret they are given: the
instance's Teams credentials are not known to the fake.

## Test plumbing once

Secret sync is tested end to end through GitHub. A new sync provider gets tests only for
its own logic, such as limits, key formatting, or pagination. A copy of the sync suite
re-tests the plumbing and the fake, not the provider.

## Vercel

The `vercel` fake answers `api.vercel.com`, scoped by the bearer API token. It holds a
project's environment variables and a team's shared variables, with the rules the sync
depends on:

- A project variable's scope is its targets, custom environment ids, and Git branch. A
  create whose scope overlaps a record with the same key is refused; with `upsert=true`
  it updates a record covering exactly its scope, or takes its scope out of one covering
  more and writes a record of its own. An upsert never writes over a record that has a
  `configurationId` (one created through a Vercel integration) and answers "already
  exists" instead, so only an update by id changes those.
- A list shows an encrypted value as ciphertext and a sensitive one as empty; a read by
  id returns the plaintext, except for a sensitive value, which is never returned.
- No update moves a variable between sensitive and another type, except that a shared
  variable can become sensitive. A sensitive variable can't target development.
- Shared variables page newest first by `createdAt`, and every variable of one create
  shares a millisecond, so a test can seed more than a page of ties (`CreatedAt` on
  `SeedSharedEnv`) to check the listing resumes with `until` and `exclude_ids`.
- Batch writes accept what they can and list the rest under `failed`, answering 400 only
  when nothing was accepted.

Seed state with `SeedEnv`, `SeedSharedEnv`, `SeedProject` (name, team, custom
environments, branches) and `SeedTeam`, and read it back with `Envs` and `SharedEnvs`.
