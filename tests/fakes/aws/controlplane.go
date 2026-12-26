package aws

import (
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// ControlPlane is a test's view of one AWS account inside fakenet, one scope per
// service host. Events, failures and the call log are per service, so a test waits on
// cp.SSM.ExpectEvent and fails cp.IAM.Fail.
//
// Every AWS JSON and Query call is a POST to "/", so a fakenet.Fail rule cannot pick
// one action. To refuse a single action, seed Deny, which answers the way AWS answers
// a policy that does not allow it.
type ControlPlane struct {
	STS            *fakenet.Scope[STSAccount]
	SSM            *fakenet.Scope[ParameterStore]
	SecretsManager *fakenet.Scope[SecretsStore]
	IAM            *fakenet.Scope[IAMAccount]
	CloudFormation *fakenet.Scope[CloudFormationAccount]
	KMS            *fakenet.Scope[KMSAccount]
	ACM            *fakenet.Scope[CertificateManager]
	ACMPCA         *fakenet.Scope[PrivateCAs]
	ELB            *fakenet.Scope[LoadBalancing]
	Route53        *fakenet.Scope[HostedZones]

	tt          *testing.T
	adminURL    string
	accessKeyID string
	mu          sync.Mutex
	regionalACM map[string]*fakenet.Scope[CertificateManager]
	regionalSTS map[string]*fakenet.Scope[STSAccount]
}

// Open returns the account an access key id addresses, and starts collecting its
// events on every host but STS, whose events the App Connection fixture already
// tracks. Call it once per credential, before Infisical is handed anything that
// writes to AWS.
func Open(tt *testing.T, adminURL, accessKeyID string) *ControlPlane {
	tt.Helper()
	return &ControlPlane{
		tt:             tt,
		adminURL:       adminURL,
		accessKeyID:    accessKeyID,
		regionalACM:    map[string]*fakenet.Scope[CertificateManager]{},
		regionalSTS:    map[string]*fakenet.Scope[STSAccount]{},
		STS:            fakenet.Open[STSAccount](tt, adminURL, STS.Host(), accessKeyID),
		SSM:            tracked[ParameterStore](tt, adminURL, SSM, accessKeyID),
		SecretsManager: tracked[SecretsStore](tt, adminURL, SecretsManager, accessKeyID),
		IAM:            tracked[IAMAccount](tt, adminURL, IAM, accessKeyID),
		CloudFormation: tracked[CloudFormationAccount](tt, adminURL, CloudFormation, accessKeyID),
		KMS:            tracked[KMSAccount](tt, adminURL, KMS, accessKeyID),
		ACM:            tracked[CertificateManager](tt, adminURL, ACM, accessKeyID),
		ACMPCA:         tracked[PrivateCAs](tt, adminURL, ACMPCA, accessKeyID),
		ELB:            tracked[LoadBalancing](tt, adminURL, ELB, accessKeyID),
		Route53:        tracked[HostedZones](tt, adminURL, Route53, accessKeyID),
	}
}

// ACMRegion is the account's ACM in region, one of ACMRegions; cp.ACM for us-east-1.
// Its events are collected from the first call on, and it lives as long as the test
// that opened the control plane.
func (cp *ControlPlane) ACMRegion(tt *testing.T, region string) *fakenet.Scope[CertificateManager] {
	tt.Helper()
	if region == Region {
		return cp.ACM
	}
	cp.mu.Lock()
	defer cp.mu.Unlock()
	sc, ok := cp.regionalACM[region]
	if !ok {
		sc = tracked[CertificateManager](cp.tt, cp.adminURL, ACMIn(region), cp.accessKeyID)
		cp.regionalACM[region] = sc
	}
	return sc
}

// STSRegion is the account's regional STS endpoint in region, one of ACMRegions; cp.STS
// for us-east-1.
func (cp *ControlPlane) STSRegion(tt *testing.T, region string) *fakenet.Scope[STSAccount] {
	tt.Helper()
	if region == Region {
		return cp.STS
	}
	cp.mu.Lock()
	defer cp.mu.Unlock()
	sc, ok := cp.regionalSTS[region]
	if !ok {
		sc = fakenet.Open[STSAccount](cp.tt, cp.adminURL, STSIn(region).Host(), cp.accessKeyID)
		cp.regionalSTS[region] = sc
	}
	return sc
}

func tracked[S any](tt *testing.T, adminURL string, svc service, accessKeyID string) *fakenet.Scope[S] {
	tt.Helper()
	fakenet.Track(tt, adminURL, svc.Host(), accessKeyID)
	return fakenet.Open[S](tt, adminURL, svc.Host(), accessKeyID)
}

// Fragment is a piece of state that belongs to one service.
type Fragment struct {
	svc  service
	body any
}

// Seed merges fragments into the services they belong to.
func (cp *ControlPlane) Seed(tt *testing.T, fragments ...Fragment) {
	tt.Helper()
	for _, f := range fragments {
		cp.seeder(tt, f.svc).Seed(tt, f.body)
	}
}

func (cp *ControlPlane) seeder(tt *testing.T, svc service) interface{ Seed(*testing.T, ...any) } {
	tt.Helper()
	switch svc.name {
	case STS.name:
		if svc.host == STSGlobal.host {
			return cp.STS
		}
		return cp.STSRegion(tt, svc.region)
	case SSM.name:
		return cp.SSM
	case SecretsManager.name:
		return cp.SecretsManager
	case IAM.name:
		return cp.IAM
	case CloudFormation.name:
		return cp.CloudFormation
	case KMS.name:
		return cp.KMS
	case ACM.name:
		return cp.ACMRegion(tt, svc.region)
	case ACMPCA.name:
		return cp.ACMPCA
	case ELB.name:
		return cp.ELB
	case Route53.name:
		return cp.Route53
	}
	tt.Fatalf("aws: no scope for service %q", svc.name)
	return nil
}

// Parameters is every parameter the account holds, by stored name.
func (cp *ControlPlane) Parameters(tt *testing.T) map[string]*Parameter {
	tt.Helper()
	return cp.SSM.State(tt).Parameters
}

// Secrets is every Secrets Manager secret the account holds, by name.
func (cp *ControlPlane) Secrets(tt *testing.T) map[string]*Secret {
	tt.Helper()
	return cp.SecretsManager.State(tt).Secrets
}

// User is an IAM user, nil when it does not exist.
func (cp *ControlPlane) User(tt *testing.T, name string) *User {
	tt.Helper()
	return cp.IAM.State(tt).Users[name]
}

// SeedParameter seeds a SecureString parameter under its full name, such as /app/DB_URL.
func SeedParameter(name, value string) Fragment {
	return Fragment{SSM, map[string]any{"parameters": map[string]any{name: map[string]any{"value": value}}}}
}

// SeedParameterWithKey seeds a SecureString parameter encrypted with the named KMS key.
func SeedParameterWithKey(name, value, keyID string) Fragment {
	return Fragment{SSM, map[string]any{"parameters": map[string]any{name: map[string]any{"value": value, "keyId": keyID}}}}
}

// SeedUnusableKey makes a KMS key one the caller may not decrypt with, so reading a
// parameter encrypted with it is refused.
func SeedUnusableKey(keyID string) Fragment {
	return Fragment{SSM, map[string]any{"unusableKeys": []string{keyID}}}
}

// SeedSecret seeds a Secrets Manager secret holding a string.
func SeedSecret(name, value string) Fragment {
	return Fragment{SecretsManager, map[string]any{"secrets": map[string]any{name: map[string]any{"secretString": value}}}}
}

// SeedUser seeds a user, holding the given access keys if any.
func SeedUser(name string, accessKeyIDs ...string) Fragment {
	keys := make([]map[string]any, 0, len(accessKeyIDs))
	for _, id := range accessKeyIDs {
		keys = append(keys, map[string]any{"accessKeyId": id})
	}
	return Fragment{IAM, map[string]any{"users": map[string]any{name: map[string]any{"accessKeys": keys}}}}
}

// SeedAccountKey makes keyID a second access key of the account accountKey addresses,
// signing with SecretAccessKey(keyID), so two App Connections reach the same account
// state. Name the account with aws.AccountID(accountKey): the keyring lives in fakenet,
// so a test process calling aws.AccountID(keyID) does not know the key.
func SeedAccountKey(accountKey, keyID string) Fragment {
	return Fragment{IAM, map[string]any{"accountKeys": map[string]string{keyID: accountKey}}}
}

// RemoveAccessKey deletes a key behind Infisical's back, as an operator would in the
// console.
func RemoveAccessKey(accessKeyID string) Fragment {
	return Fragment{IAM, map[string]any{"removedAccessKeys": []string{accessKeyID}}}
}

// SeedStack seeds a stack in a status such as CREATE_COMPLETE.
func SeedStack(name, status string) Fragment {
	return Fragment{CloudFormation, map[string]any{"stacks": map[string]any{name: map[string]any{"stackStatus": status}}}}
}

// SeedRole seeds a role in the account accountKey addresses, assumable as its trust
// policy allows (see TrustPolicy). Seed it on that same account's control plane.
func SeedRole(accountKey, name, trustPolicy string) Fragment {
	return Fragment{IAM, map[string]any{"roles": map[string]any{name: map[string]any{"owner": accountKey, "assumeRolePolicyDocument": trustPolicy}}}}
}

// SeedKey seeds a symmetric KMS key under a UUID key id.
func SeedKey(keyID string) Fragment {
	return Fragment{KMS, map[string]any{"keys": map[string]any{keyID: map[string]any{}}}}
}

// Deny makes the account's policy refuse one action, such as Deny(SSM, "PutParameter").
func Deny(svc service, action string) Fragment {
	return Fragment{svc, Policy{Denied: []string{svc.name + ":" + action}}}
}

// ACMInvocations is how many calls to action ACM in region received from the account,
// each counted once however many times the SDK retried it.
func (cp *ControlPlane) ACMInvocations(tt *testing.T, region, action string) int {
	tt.Helper()
	return cp.ACMRegion(tt, region).State(tt).Invocations[action]
}

// Certificates is every ACM certificate the account holds, by ARN.
func (cp *ControlPlane) Certificates(tt *testing.T) map[string]*ACMCertificate {
	tt.Helper()
	return cp.ACM.State(tt).Certificates
}

// SeedACMCertificate seeds a certificate someone else imported into ACM, self-signed
// for domain.
func SeedACMCertificate(domain string) Fragment {
	return Fragment{ACM, map[string]any{"certificates": map[string]any{domain: map[string]any{"domainName": domain}}}}
}

// RemoveACMCertificate deletes a certificate behind Infisical's back.
func RemoveACMCertificate(arn string) Fragment {
	return Fragment{ACM, map[string]any{"removedCertificates": []string{arn}}}
}

// CertificatesIn is every ACM certificate the account holds in region, by ARN.
func (cp *ControlPlane) CertificatesIn(tt *testing.T, region string) map[string]*ACMCertificate {
	tt.Helper()
	return cp.ACMRegion(tt, region).State(tt).Certificates
}

// ACMCertificateARN is a fresh ARN for a certificate in region of the account an access
// key id belongs to, for a test that needs the ARN before seeding (to put it in another
// certificate's InUseBy, or to seed one ARN whose account or region does not match).
func ACMCertificateARN(accessKeyID, region string) string {
	return "arn:aws:acm:" + region + ":" + AccountID(accessKeyID) + ":certificate/" + requestID()
}

// SeedACMCertificatesIn seeds certificates into ACM in region, as a customer's own
// account holds them for discovery to find. Each takes the fields it sets: DomainName
// (and SubjectAlternativeNames) for a made-up self-signed body, or Certificate for a
// given one; Status (ISSUED by default; EXPIRED makes up a body that expired yesterday);
// KeyAlgorithm such as EC_prime256v1 (RSA_2048 by default); InUseBy; KeyPairOrigin;
// RootHierarchyType; WithholdBody; NotBefore and NotAfter; and ARN, which defaults to one
// in region of the seeding account. Read the ARNs back with CertificatesIn.
func SeedACMCertificatesIn(region string, certs ...ACMCertificate) Fragment {
	byName := make(map[string]ACMCertificate, len(certs))
	for i, c := range certs {
		byName[strconv.Itoa(i)] = c
	}
	return Fragment{ACMIn(region), map[string]any{"certificates": byName}}
}

// RemoveACMCertificateIn deletes a certificate in region behind Infisical's back.
func RemoveACMCertificateIn(region, arn string) Fragment {
	return Fragment{ACMIn(region), map[string]any{"removedCertificates": []string{arn}}}
}

// RegionNotEnabled makes ACM and STS in region answer as AWS does in an opt-in region
// the account has not enabled: UnrecognizedClientException "The security token included
// in the request is invalid" from ACM, InvalidClientTokenId from STS.
func RegionNotEnabled(region string) []Fragment {
	return regionEnabled(region, false)
}

// RegionEnabled undoes RegionNotEnabled.
func RegionEnabled(region string) []Fragment {
	return regionEnabled(region, true)
}

func regionEnabled(region string, enabled bool) []Fragment {
	notEnabled := !enabled
	p := Policy{RegionNotEnabled: &notEnabled}
	return []Fragment{{ACMIn(region), p}, {STSIn(region), p}}
}

// ThrottleACM makes ACM in region throttle the account at perSecond requests per action,
// such as ACMQuotas, answering ThrottlingException "Rate exceeded" past it. A rate of 0
// lifts that action's limit.
func ThrottleACM(region string, perSecond map[string]float64) Fragment {
	return Fragment{ACMIn(region), map[string]any{"rateLimits": perSecond}}
}

// UnavailableACM puts ACM in region in an outage for each action, such as
// ACMOutageLaterPages for ListCertificates. ACMOutageNone lifts it.
func UnavailableACM(region string, outages map[string]ACMOutage) Fragment {
	return Fragment{ACMIn(region), map[string]any{"outages": outages}}
}

// CapACMListPage makes ListCertificates in region return at most size certificates a
// page, however many MaxItems asks for, as ACM may. A size of 0 lifts the cap.
func CapACMListPage(region string, size int) Fragment {
	return Fragment{ACMIn(region), map[string]any{"listPageSize": size}}
}

// SlowACM makes ACM in region wait before answering each call to an action, such as
// 150ms for ListCertificates. A delay of 0 removes it.
func SlowACM(region string, latency map[string]time.Duration) Fragment {
	ms := make(map[string]int, len(latency))
	for action, d := range latency {
		ms[action] = int(d.Milliseconds())
	}
	return Fragment{ACMIn(region), map[string]any{"latencyMs": ms}}
}

// SeedPrivateCA seeds an AWS Private CA in a status such as ACTIVE or DISABLED, on an
// RSA-2048 key.
func SeedPrivateCA(arn, status string) Fragment {
	return Fragment{ACMPCA, map[string]any{"authorities": map[string]any{arn: map[string]any{"status": status}}}}
}

// ShortLivedNextACMCertificate makes the next certificate ACM issues valid for days
// rather than AmazonIssuedValidityDays.
func ShortLivedNextACMCertificate(days int) Fragment {
	return Fragment{ACM, map[string]any{"nextValidityDays": days}}
}

// HoldACMValidation keeps every certificate requested from now on in PENDING_VALIDATION
// until ReleaseACMValidation.
func HoldACMValidation() Fragment {
	return Fragment{ACM, map[string]any{"holdValidation": true}}
}

// ReleaseACMValidation issues every certificate held in PENDING_VALIDATION and stops
// holding new ones.
func ReleaseACMValidation() Fragment {
	return Fragment{ACM, map[string]any{"releaseValidation": true}}
}

// ShortLivedNextPrivateCertificate makes the next certificate a Private CA of the account
// issues valid for days, whatever validity it was asked for.
func ShortLivedNextPrivateCertificate(days int) Fragment {
	return Fragment{ACMPCA, map[string]any{"nextValidityDays": days}}
}

// HoldPrivateCertificates keeps every certificate issued from now on in progress until
// ReleasePrivateCertificates.
func HoldPrivateCertificates() Fragment {
	return Fragment{ACMPCA, map[string]any{"holdIssued": true}}
}

// ReleasePrivateCertificates makes every held certificate available and stops holding
// new ones.
func ReleasePrivateCertificates() Fragment {
	return Fragment{ACMPCA, map[string]any{"releaseIssued": true}}
}

// PrivateCAARN is an ARN for a Private CA in the account an access key id belongs to.
func PrivateCAARN(accessKeyID string) string {
	return "arn:aws:acm-pca:" + Region + ":" + AccountID(accessKeyID) + ":certificate-authority/" + requestID()
}

// SeedListener seeds an HTTPS listener on a load balancer, serving defaultCertificate.
func SeedListener(arn, loadBalancerArn string, port int, defaultCertificate string) Fragment {
	return Fragment{ELB, map[string]any{"listeners": map[string]any{arn: map[string]any{
		"loadBalancerArn": loadBalancerArn, "port": port, "defaultCertificate": defaultCertificate,
	}}}}
}

// SeedHostedZone seeds a public hosted zone for a domain name.
func SeedHostedZone(id, name string) Fragment {
	return Fragment{Route53, map[string]any{"zones": map[string]any{id: map[string]any{"name": name}}}}
}
