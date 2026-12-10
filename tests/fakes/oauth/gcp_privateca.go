package oauth

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"hash/fnv"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/Infisical/infisical/tests/fakes/internal/issuer"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/google/uuid"
)

// GCPCAService answers as Certificate Authority Service v1, privateca.googleapis.com: the
// CA pools an impersonated service account can reach and the certificates their CAs
// issue. Like Certificate Manager it is scoped by the impersonated account's email.
var GCPCAService = gcpService{host: "privateca.googleapis.com", newFake: newGCPCAService}

// CA pool tiers.
const (
	GCPTierEnterprise = "ENTERPRISE"
	GCPTierDevOps     = "DEVOPS"
)

// IAM permissions each call checks, for DenyGCPPermissions.
const (
	GCPPermCaPoolsGet         = "privateca.caPools.get"
	GCPPermCertificatesCreate = "privateca.certificates.create"
	GCPPermCertificatesGet    = "privateca.certificates.get"
	GCPPermCertificatesUpdate = "privateca.certificates.update"
)

// CAService is the CA pools one service account can reach, by full resource name
// (projects/<p>/locations/<l>/caPools/<pool>), and every certificate an Enterprise pool
// stored, by full resource name.
type CAService struct {
	Pools        map[string]*GCPCaPool         `json:"pools"`
	Certificates map[string]*GCPCASCertificate `json:"certificates"`

	// Creates and Revokes are every certificates.create and certificates.revoke call
	// that reached the service, refused ones included, oldest first.
	Creates []GCPCASCreateCall `json:"creates"`
	Revokes []GCPCASRevokeCall `json:"revokes"`

	// Denied are IAM permissions the account lacks on every resource.
	Denied []string `json:"denied,omitempty"`
	// DisabledProjects are projects where the API is not enabled.
	DisabledProjects []string `json:"disabledProjects,omitempty"`
	// FailCreates answers the next certificates.create calls with an error.
	FailCreates *GCPCASFailure `json:"failCreates,omitempty"`
	// RevokeRevokedSucceeds answers a revoke of a revoked certificate with the
	// certificate as it stands instead of FAILED_PRECONDITION. Google does not document
	// which of the two it does.
	RevokeRevokedSucceeds bool `json:"revokeRevokedSucceeds,omitempty"`
	// RequestIDsExpire makes every call arrive after Google's request ID window, about an
	// hour: a repeated requestId is a new request, not a replay of the first answer.
	RequestIDsExpire bool `json:"requestIdsExpire,omitempty"`

	mu      sync.Mutex
	mux     *http.ServeMux
	events  fakenet.Emitter
	signers map[string]*casSigner
	// created and revoked are what a call with a requestId answered, so a retry with the
	// same id gets the first answer rather than a second certificate or revocation. A
	// DevOps pool's creates are the exception.
	created map[string]*GCPCASCertificate
	revoked map[string]*GCPCASCertificate
}

// GCPCaPool is a CA pool as a test seeds it: Google's fields, plus the state of the one
// CA in it, which Google does not return on the pool.
type GCPCaPool struct {
	Name           string             `json:"name"`
	Tier           string             `json:"tier"`
	IssuancePolicy *GCPIssuancePolicy `json:"issuancePolicy,omitempty"`

	// CAState is the pool's CA's state; only ENABLED issues. Defaults to ENABLED.
	CAState string `json:"caState,omitempty"`
	// RootOnly makes the pool's CA a root that issues straight to leaves, so Google
	// returns a chain of one. Otherwise it is an issuing CA under a root, a chain of two.
	RootOnly bool `json:"rootOnly,omitempty"`
	// CertificateAuthority is the CA's resource name, and CACertificates its chain from
	// itself to the root. The fake sets both when the pool is seeded.
	CertificateAuthority string   `json:"certificateAuthority,omitempty"`
	CACertificates       []string `json:"caCertificates,omitempty"`
}

// GCPIssuancePolicy is the part of a pool's issuance policy the fake enforces.
type GCPIssuancePolicy struct {
	// MaximumLifetime is a duration such as "86400s". A longer lifetime is shortened to
	// it silently, as Google does.
	MaximumLifetime      string                  `json:"maximumLifetime,omitempty"`
	AllowedIssuanceModes *GCPIssuanceModes       `json:"allowedIssuanceModes,omitempty"`
	IdentityConstraints  *GCPIdentityConstraints `json:"identityConstraints,omitempty"`
	BaselineValues       *GCPX509Parameters      `json:"baselineValues,omitempty"`
}

// GCPIssuanceModes says which of the two request modes a pool accepts once set.
type GCPIssuanceModes struct {
	AllowCsrBasedIssuance    bool `json:"allowCsrBasedIssuance,omitempty"`
	AllowConfigBasedIssuance bool `json:"allowConfigBasedIssuance,omitempty"`
}

// GCPIdentityConstraints discard the requested subject or SANs when passthrough is off.
type GCPIdentityConstraints struct {
	AllowSubjectPassthrough         bool `json:"allowSubjectPassthrough,omitempty"`
	AllowSubjectAltNamesPassthrough bool `json:"allowSubjectAltNamesPassthrough,omitempty"`
}

// GCPCertificateConfig is a config mode request: the identity and key to certify.
type GCPCertificateConfig struct {
	SubjectConfig *GCPSubjectConfig  `json:"subjectConfig,omitempty"`
	PublicKey     *GCPPublicKey      `json:"publicKey,omitempty"`
	X509Config    *GCPX509Parameters `json:"x509Config,omitempty"`
	SubjectKeyID  json.RawMessage    `json:"subjectKeyId,omitempty"`
}

type GCPSubjectConfig struct {
	Subject        *GCPSubject         `json:"subject,omitempty"`
	SubjectAltName *GCPSubjectAltNames `json:"subjectAltName,omitempty"`
}

type GCPSubject struct {
	CommonName         string          `json:"commonName,omitempty"`
	CountryCode        string          `json:"countryCode,omitempty"`
	Organization       string          `json:"organization,omitempty"`
	OrganizationalUnit string          `json:"organizationalUnit,omitempty"`
	Locality           string          `json:"locality,omitempty"`
	Province           string          `json:"province,omitempty"`
	StreetAddress      string          `json:"streetAddress,omitempty"`
	PostalCode         string          `json:"postalCode,omitempty"`
	RdnSequence        json.RawMessage `json:"rdnSequence,omitempty"`
}

type GCPSubjectAltNames struct {
	DNSNames       []string        `json:"dnsNames,omitempty"`
	URIs           []string        `json:"uris,omitempty"`
	EmailAddresses []string        `json:"emailAddresses,omitempty"`
	IPAddresses    []string        `json:"ipAddresses,omitempty"`
	CustomSans     json.RawMessage `json:"customSans,omitempty"`
}

// GCPPublicKey is a public key; Key is the PEM text, base64 encoded as JSON bytes are.
type GCPPublicKey struct {
	Key    string `json:"key"`
	Format string `json:"format"`
}

type GCPX509Parameters struct {
	KeyUsage             *GCPKeyUsage       `json:"keyUsage,omitempty"`
	CaOptions            *GCPCaOptions      `json:"caOptions,omitempty"`
	AdditionalExtensions []GCPX509Extension `json:"additionalExtensions,omitempty"`
	PolicyIDs            json.RawMessage    `json:"policyIds,omitempty"`
	AiaOcspServers       json.RawMessage    `json:"aiaOcspServers,omitempty"`
	NameConstraints      json.RawMessage    `json:"nameConstraints,omitempty"`
}

type GCPKeyUsage struct {
	BaseKeyUsage             *GCPKeyUsageOptions         `json:"baseKeyUsage,omitempty"`
	ExtendedKeyUsage         *GCPExtendedKeyUsageOptions `json:"extendedKeyUsage,omitempty"`
	UnknownExtendedKeyUsages []GCPObjectID               `json:"unknownExtendedKeyUsages,omitempty"`
}

type GCPKeyUsageOptions struct {
	DigitalSignature  bool `json:"digitalSignature,omitempty"`
	ContentCommitment bool `json:"contentCommitment,omitempty"`
	KeyEncipherment   bool `json:"keyEncipherment,omitempty"`
	DataEncipherment  bool `json:"dataEncipherment,omitempty"`
	KeyAgreement      bool `json:"keyAgreement,omitempty"`
	CertSign          bool `json:"certSign,omitempty"`
	CrlSign           bool `json:"crlSign,omitempty"`
	EncipherOnly      bool `json:"encipherOnly,omitempty"`
	DecipherOnly      bool `json:"decipherOnly,omitempty"`
}

type GCPExtendedKeyUsageOptions struct {
	ServerAuth      bool `json:"serverAuth,omitempty"`
	ClientAuth      bool `json:"clientAuth,omitempty"`
	CodeSigning     bool `json:"codeSigning,omitempty"`
	EmailProtection bool `json:"emailProtection,omitempty"`
	TimeStamping    bool `json:"timeStamping,omitempty"`
	OcspSigning     bool `json:"ocspSigning,omitempty"`
}

type GCPObjectID struct {
	ObjectIDPath []int `json:"objectIdPath"`
}

type GCPCaOptions struct {
	IsCa                *bool `json:"isCa,omitempty"`
	MaxIssuerPathLength *int  `json:"maxIssuerPathLength,omitempty"`
}

// GCPX509Extension is a custom extension; Value is base64 DER.
type GCPX509Extension struct {
	ObjectID GCPObjectID `json:"objectId"`
	Critical bool        `json:"critical,omitempty"`
	Value    string      `json:"value"`
}

// GCPCASCertificate is a certificate as the API returns it.
type GCPCASCertificate struct {
	Name                       string                     `json:"name"`
	IssuerCertificateAuthority string                     `json:"issuerCertificateAuthority,omitempty"`
	Lifetime                   string                     `json:"lifetime"`
	SubjectMode                string                     `json:"subjectMode,omitempty"`
	Config                     *GCPCertificateConfig      `json:"config,omitempty"`
	PemCsr                     string                     `json:"pemCsr,omitempty"`
	PemCertificate             string                     `json:"pemCertificate,omitempty"`
	PemCertificateChain        []string                   `json:"pemCertificateChain,omitempty"`
	CertificateDescription     *GCPCertificateDescription `json:"certificateDescription,omitempty"`
	RevocationDetails          *GCPRevocationDetails      `json:"revocationDetails,omitempty"`
	Labels                     map[string]string          `json:"labels,omitempty"`
	CreateTime                 string                     `json:"createTime"`
	UpdateTime                 string                     `json:"updateTime"`
}

type GCPCertificateDescription struct {
	SubjectDescription GCPSubjectDescription `json:"subjectDescription"`
	PublicKey          GCPPublicKey          `json:"publicKey"`
	CertFingerprint    struct {
		Sha256Hash string `json:"sha256Hash"`
	} `json:"certFingerprint"`
}

type GCPSubjectDescription struct {
	Subject         GCPSubject         `json:"subject"`
	SubjectAltName  GCPSubjectAltNames `json:"subjectAltName"`
	HexSerialNumber string             `json:"hexSerialNumber"`
	Lifetime        string             `json:"lifetime"`
	NotBeforeTime   string             `json:"notBeforeTime"`
	NotAfterTime    string             `json:"notAfterTime"`
}

type GCPRevocationDetails struct {
	RevocationState string `json:"revocationState"`
	RevocationTime  string `json:"revocationTime"`
}

// GCPCASCreateCall is one certificates.create call: what was asked and what it got.
type GCPCASCreateCall struct {
	Parent        string `json:"parent"`
	CertificateID string `json:"certificateId,omitempty"`
	RequestID     string `json:"requestId,omitempty"`
	ValidateOnly  bool   `json:"validateOnly,omitempty"`
	// Mode is "config", "pemCsr", "both" or "none", by which of the two the body set.
	Mode     string                `json:"mode"`
	Lifetime string                `json:"lifetime,omitempty"`
	Config   *GCPCertificateConfig `json:"config,omitempty"`
	PemCsr   string                `json:"pemCsr,omitempty"`
	// Status is what the call was answered with, and Certificate the name it returned.
	Status      int    `json:"status"`
	Certificate string `json:"certificate,omitempty"`
	// Replayed is a call whose requestId an earlier call already used.
	Replayed bool `json:"replayed,omitempty"`
}

// GCPCASRevokeCall is one certificates.revoke call.
type GCPCASRevokeCall struct {
	Certificate string `json:"certificate"`
	Reason      string `json:"reason"`
	RequestID   string `json:"requestId,omitempty"`
	Status      int    `json:"status"`
}

// GCPCASFailure answers the next Count certificates.create calls with Code. With
// AfterIssue the certificate is issued and stored first, as when Google's answer is lost
// on the way back, so only a retry with the same requestId gets it.
type GCPCASFailure struct {
	Count      int  `json:"count"`
	Code       int  `json:"code"`
	AfterIssue bool `json:"afterIssue,omitempty"`
}

// GCPCASCertificateIssued is a certificate a pool's CA signed, stored or not.
type GCPCASCertificateIssued struct {
	Name          string `json:"name"`
	CertificateID string `json:"certificateId,omitempty"`
	RequestID     string `json:"requestId,omitempty"`
	Serial        string `json:"serial"`
}

// GCPCASCertificateRevoked is a stored certificate revoked with a Google reason.
type GCPCASCertificateRevoked struct {
	Name   string `json:"name"`
	Reason string `json:"reason"`
}

func (GCPCASCertificateIssued) EventName() string  { return "gcp.cas-certificate-issued" }
func (GCPCASCertificateRevoked) EventName() string { return "gcp.cas-certificate-revoked" }

// GCPCaPoolName is a pool's full resource name.
func GCPCaPoolName(project, location, pool string) string {
	return "projects/" + project + "/locations/" + location + "/caPools/" + pool
}

// GCPProjectNumber is the number Google gives a project ID. Google accepts either in a
// request path but names the resources it returns with the number, so a certificate
// issued from projects/<id>/... is called projects/<number>/....
func GCPProjectNumber(project string) string {
	if casNumeric.MatchString(project) {
		return project
	}
	h := fnv.New64a()
	_, _ = h.Write([]byte(project))
	return strconv.FormatUint(100000000000+h.Sum64()%900000000000, 10)
}

// GCPCertificateName is the name Google gives a certificate issued from a pool, with
// the project as its number.
func GCPCertificateName(pool, certificateID string) string {
	return casNumbered(pool) + "/certificates/" + certificateID
}

// casNumbered rewrites a resource name's project to its number.
func casNumbered(name string) string {
	parts := strings.SplitN(name, "/", 3)
	if len(parts) < 3 || parts[0] != "projects" {
		return name
	}
	return "projects/" + GCPProjectNumber(parts[1]) + "/" + parts[2]
}

// SeedGCPCaPool is a seed fragment creating or replacing a pool. Its CA keeps its keys
// across reseeding, so certificates it already issued still chain to it.
func SeedGCPCaPool(pool GCPCaPool) any {
	return map[string]any{"pools": map[string]any{pool.Name: pool}}
}

// DenyGCPPermissions removes IAM permissions from the account on every resource.
func DenyGCPPermissions(permissions ...string) any {
	return map[string]any{"denied": permissions}
}

// DisableGCPCAServiceAPI turns the API off in a project.
func DisableGCPCAServiceAPI(project string) any {
	return map[string]any{"disabledProjects": []string{project}}
}

// FailGCPCertificateCreates answers the next certificates.create calls with an error.
func FailGCPCertificateCreates(f GCPCASFailure) any {
	return map[string]any{"failCreates": f}
}

// RevokeRevokedGCPCertificateSucceeds answers a second revoke with the certificate.
func RevokeRevokedGCPCertificateSucceeds() any {
	return map[string]any{"revokeRevokedSucceeds": true}
}

// ExpireGCPRequestIDs makes every call from now on arrive after Google's request ID
// window, so a retry with the same requestId is answered as a new request.
func ExpireGCPRequestIDs() any {
	return map[string]any{"requestIdsExpire": true}
}

var (
	casPoolName      = regexp.MustCompile(`^projects/[^/]+/locations/[^/]+/caPools/[^/]+$`)
	casCertificateID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,63}$`)
	casNumeric       = regexp.MustCompile(`^[0-9]+$`)
)

// casLocations are the locations Certificate Authority Service runs in.
var casLocations = []string{
	"africa-south1", "asia-east1", "asia-east2", "asia-northeast1", "asia-northeast2", "asia-northeast3",
	"asia-south1", "asia-south2", "asia-southeast1", "asia-southeast2", "australia-southeast1",
	"australia-southeast2", "europe-central2", "europe-north1", "europe-southwest1", "europe-west1",
	"europe-west2", "europe-west3", "europe-west4", "europe-west6", "europe-west8", "europe-west9",
	"europe-west10", "europe-west12", "me-central1", "me-central2", "me-west1", "northamerica-northeast1",
	"northamerica-northeast2", "southamerica-east1", "southamerica-west1", "us-central1", "us-east1",
	"us-east4", "us-east5", "us-south1", "us-west1", "us-west2", "us-west3", "us-west4",
}

// casCommonNameMax is RFC 5280's upper bound on a common name, which Google enforces.
const casCommonNameMax = 64

var casRevocationReasons = []string{
	"REVOCATION_REASON_UNSPECIFIED", "KEY_COMPROMISE", "CERTIFICATE_AUTHORITY_COMPROMISE", "AFFILIATION_CHANGED",
	"SUPERSEDED", "CESSATION_OF_OPERATION", "CERTIFICATE_HOLD", "PRIVILEGE_WITHDRAWN", "ATTRIBUTE_AUTHORITY_COMPROMISE",
}

func newGCPCAService(events fakenet.Emitter) fakenet.Fake {
	c := &CAService{
		Pools: map[string]*GCPCaPool{}, Certificates: map[string]*GCPCASCertificate{},
		Creates: []GCPCASCreateCall{}, Revokes: []GCPCASRevokeCall{},
		events: events, signers: map[string]*casSigner{},
		created: map[string]*GCPCASCertificate{}, revoked: map[string]*GCPCASCertificate{},
	}
	c.mux = http.NewServeMux()
	c.mux.HandleFunc("GET /v1/projects/{project}/locations/{location}/caPools/{pool}", c.getPool)
	c.mux.HandleFunc("POST /v1/projects/{project}/locations/{location}/caPools/{pool}/certificates", c.create)
	c.mux.HandleFunc("GET /v1/projects/{project}/locations/{location}/caPools/{pool}/certificates/{id}", c.getCertificate)
	// The method rides on the last segment, <id>:revoke, which a pattern cannot split.
	c.mux.HandleFunc("POST /v1/projects/{project}/locations/{location}/caPools/{pool}/certificates/{call}", c.revoke)
	c.mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		gcpError(w, http.StatusNotFound, "NOT_FOUND", "The requested URL was not found on this server.")
	})
	return c
}

func (c *CAService) ServeHTTP(w http.ResponseWriter, r *http.Request) { c.mux.ServeHTTP(w, r) }

// casStatus is a Google error answer: the HTTP status, the canonical code, a message,
// and the ErrorInfo detail Google attaches to refusals a client tells apart by reason.
type casStatus struct {
	httpStatus int
	code       string
	message    string
	info       map[string]any
}

func (e *casStatus) body() map[string]any {
	inner := map[string]any{"code": e.httpStatus, "message": e.message, "status": e.code}
	if e.info != nil {
		inner["details"] = []any{e.info}
	}
	return map[string]any{"error": inner}
}

func casErr(httpStatus int, code, format string, args ...any) *casStatus {
	return &casStatus{httpStatus: httpStatus, code: code, message: fmt.Sprintf(format, args...)}
}

func casInvalid(format string, args ...any) *casStatus {
	return casErr(http.StatusBadRequest, "INVALID_ARGUMENT", format, args...)
}

func casFailedPrecondition(format string, args ...any) *casStatus {
	return casErr(http.StatusBadRequest, "FAILED_PRECONDITION", format, args...)
}

// casInjected is the body Google sends for a status the test injects.
func casInjected(httpStatus int) *casStatus {
	switch httpStatus {
	case http.StatusTooManyRequests:
		e := casErr(httpStatus, "RESOURCE_EXHAUSTED", "Quota exceeded for quota metric 'Certificate creation requests' and limit 'Certificate creation requests per minute' of service 'privateca.googleapis.com'.")
		e.info = map[string]any{"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "RATE_LIMIT_EXCEEDED", "domain": "googleapis.com",
			"metadata": map[string]string{"service": "privateca.googleapis.com"}}
		return e
	case http.StatusServiceUnavailable:
		return casErr(httpStatus, "UNAVAILABLE", "The service is currently unavailable.")
	case http.StatusGatewayTimeout:
		return casErr(httpStatus, "DEADLINE_EXCEEDED", "The request deadline was exceeded.")
	case http.StatusInternalServerError:
		return casErr(httpStatus, "INTERNAL", "Internal error encountered.")
	}
	return casErr(httpStatus, strings.ToUpper(strings.ReplaceAll(http.StatusText(httpStatus), " ", "_")), "%s", http.StatusText(httpStatus))
}

// casPath is the pool a request's path names. The project is as the caller wrote it,
// its ID or its number, and projectID is the ID the pools were seeded under.
type casPath struct {
	project, projectID, location, pool string
	known                              bool
}

// pathOf reads the pool out of a request's path. The caller holds c.mu.
func (c *CAService) pathOf(r *http.Request) casPath {
	p := casPath{project: r.PathValue("project"), location: r.PathValue("location"), pool: r.PathValue("pool")}
	p.projectID = p.project
	for name := range c.Pools {
		id := strings.SplitN(name, "/", 3)[1]
		if id == p.project || GCPProjectNumber(id) == p.project {
			p.projectID, p.known = id, true
			break
		}
	}
	return p
}

// poolName is the pool's name as it was seeded, the key into Pools.
func (p casPath) poolName() string { return GCPCaPoolName(p.projectID, p.location, p.pool) }

// certificateName is the name Google gives a certificate in the pool.
func (p casPath) certificateName(id string) string { return GCPCertificateName(p.poolName(), id) }

// access is the check Google makes before it looks at the resource: the project the
// account can reach, the API enabled in it, a location Google runs in, then the
// permission. A missing resource is only reported to a caller that holds the
// permission. The caller holds c.mu.
func (c *CAService) access(p casPath, permission, resource string) *casStatus {
	if !p.known {
		return casErr(http.StatusForbidden, "PERMISSION_DENIED", "Permission denied on resource project %s", p.project)
	}
	if slices.Contains(c.DisabledProjects, p.projectID) {
		e := casErr(http.StatusForbidden, "PERMISSION_DENIED",
			"Certificate Authority API has not been used in project %s before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/privateca.googleapis.com/overview?project=%s then retry. If you enabled this API recently, wait a few minutes for the action to propagate to our systems and retry.", p.project, p.project)
		e.info = map[string]any{"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "SERVICE_DISABLED", "domain": "googleapis.com",
			"metadata": map[string]string{"service": "privateca.googleapis.com", "consumer": "projects/" + p.project}}
		return e
	}
	if !slices.Contains(casLocations, p.location) {
		return casErr(http.StatusForbidden, "PERMISSION_DENIED", "Location %s is not found or access is unauthorized", p.location)
	}
	if !slices.Contains(c.Denied, permission) {
		return nil
	}
	var e *casStatus
	if strings.HasSuffix(permission, ".get") {
		e = casErr(http.StatusForbidden, "PERMISSION_DENIED", "Read access to project %s was denied", p.project)
	} else {
		e = casErr(http.StatusForbidden, "PERMISSION_DENIED", "Permission '%s' denied on '%s'", permission, casNumbered(resource))
	}
	e.info = map[string]any{"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "IAM_PERMISSION_DENIED", "domain": "iam.googleapis.com",
		"metadata": map[string]string{"permission": permission, "resource": casNumbered(resource)}}
	return e
}

func casNotFound(name string) *casStatus {
	return casErr(http.StatusNotFound, "NOT_FOUND", "Resource '%s' was not found", name)
}

func (c *CAService) getPool(w http.ResponseWriter, r *http.Request) {
	c.mu.Lock()
	defer c.mu.Unlock()
	p := c.pathOf(r)
	if e := c.access(p, GCPPermCaPoolsGet, p.poolName()); e != nil {
		writeJSON(w, e.httpStatus, e.body())
		return
	}
	pool, ok := c.Pools[p.poolName()]
	if !ok {
		writeJSON(w, http.StatusNotFound, casNotFound(GCPCaPoolName(p.project, p.location, p.pool)).body())
		return
	}
	out := map[string]any{"name": pool.Name, "tier": pool.Tier}
	if pool.IssuancePolicy != nil {
		out["issuancePolicy"] = pool.IssuancePolicy
	}
	writeJSON(w, http.StatusOK, out)
}

func (c *CAService) getCertificate(w http.ResponseWriter, r *http.Request) {
	c.mu.Lock()
	defer c.mu.Unlock()
	p := c.pathOf(r)
	name := p.certificateName(r.PathValue("id"))
	if e := c.access(p, GCPPermCertificatesGet, name); e != nil {
		writeJSON(w, e.httpStatus, e.body())
		return
	}
	cert, ok := c.Certificates[name]
	if !ok {
		writeJSON(w, http.StatusNotFound, casNotFound(name).body())
		return
	}
	writeJSON(w, http.StatusOK, cert)
}

// casCertificateInput is every field Google accepts on a Certificate. The decoder
// refuses any other, as Google does, so a misspelt field fails here as it would there.
type casCertificateInput struct {
	Lifetime               string                `json:"lifetime"`
	PemCsr                 string                `json:"pemCsr"`
	Config                 *GCPCertificateConfig `json:"config"`
	SubjectMode            string                `json:"subjectMode"`
	Labels                 map[string]string     `json:"labels"`
	CertificateTemplate    string                `json:"certificateTemplate"`
	RequestedNotBeforeTime string                `json:"requestedNotBeforeTime"`

	// Output only, so ignored on create.
	Name                       json.RawMessage `json:"name"`
	IssuerCertificateAuthority json.RawMessage `json:"issuerCertificateAuthority"`
	PemCertificate             json.RawMessage `json:"pemCertificate"`
	PemCertificateChain        json.RawMessage `json:"pemCertificateChain"`
	CertificateDescription     json.RawMessage `json:"certificateDescription"`
	RevocationDetails          json.RawMessage `json:"revocationDetails"`
	CreateTime                 json.RawMessage `json:"createTime"`
	UpdateTime                 json.RawMessage `json:"updateTime"`
}

func (c *CAService) create(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	call := GCPCASCreateCall{
		Parent:        GCPCaPoolName(r.PathValue("project"), r.PathValue("location"), r.PathValue("pool")),
		CertificateID: q.Get("certificateId"),
		RequestID:     q.Get("requestId"),
		ValidateOnly:  q.Get("validateOnly") == "true",
		Mode:          "none",
	}
	var in casCertificateInput
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	decodeErr := dec.Decode(&in)
	if decodeErr == nil {
		call.Lifetime, call.Config, call.PemCsr = in.Lifetime, in.Config, in.PemCsr
		switch {
		case in.Config != nil && in.PemCsr != "":
			call.Mode = "both"
		case in.Config != nil:
			call.Mode = "config"
		case in.PemCsr != "":
			call.Mode = "pemCsr"
		}
	}

	c.mu.Lock()
	cert, issued, e := c.createLocked(r, &call, in, decodeErr)
	var out GCPCASCertificate
	if e != nil {
		call.Status = e.httpStatus
	} else {
		call.Status, call.Certificate, out = http.StatusOK, cert.Name, *cert
	}
	c.Creates = append(c.Creates, call)
	c.mu.Unlock()

	if issued != nil {
		c.events.Publish(*issued)
	}
	if e != nil {
		writeJSON(w, e.httpStatus, e.body())
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// createLocked answers a create, returning the certificate to send back and the event
// to publish if a certificate was signed. The caller holds c.mu.
func (c *CAService) createLocked(r *http.Request, call *GCPCASCreateCall, in casCertificateInput, decodeErr error) (*GCPCASCertificate, *GCPCASCertificateIssued, *casStatus) {
	p := c.pathOf(r)
	if e := c.access(p, GCPPermCertificatesCreate, call.Parent); e != nil {
		return nil, nil, e
	}
	var lost *casStatus
	if f := c.FailCreates; f != nil && f.Count > 0 {
		if f.Count--; f.Count == 0 {
			c.FailCreates = nil
		}
		if !f.AfterIssue {
			return nil, nil, casInjected(f.Code)
		}
		lost = casInjected(f.Code)
	}
	if call.RequestID != "" {
		if id, err := uuid.Parse(call.RequestID); err != nil || id == uuid.Nil {
			return nil, nil, casInvalid("Invalid request_id %q: it must be a non-zero UUID.", call.RequestID)
		}
		// A DevOps pool ignores requestId: the same id twice signs two certificates.
		devOps := c.Pools[p.poolName()] != nil && c.Pools[p.poolName()].Tier == GCPTierDevOps
		if first, ok := c.created[call.RequestID]; ok && !c.RequestIDsExpire && !devOps {
			call.Replayed = true
			if lost != nil {
				return nil, nil, lost
			}
			return first, nil, nil
		}
	}
	if decodeErr != nil {
		return nil, nil, casInvalid("Invalid JSON payload received. %v", decodeErr)
	}
	pool, ok := c.Pools[p.poolName()]
	if !ok {
		return nil, nil, casNotFound(call.Parent)
	}
	switch call.Mode {
	case "both":
		return nil, nil, casInvalid("Only one of pem_csr and config may be set.")
	case "none":
		return nil, nil, casInvalid("One of pem_csr or config must be set.")
	case "config":
		if sc := in.Config.SubjectConfig; sc != nil && sc.Subject != nil && utf8.RuneCountInString(sc.Subject.CommonName) > casCommonNameMax {
			return nil, nil, casInvalid("The CreateCertificateRequest proto is invalid:\n  * certificate.config.subject_config.subject.common_name: Field `common_name` exceeds maximum length of `%d` specified in RFC 5280", casCommonNameMax)
		}
	}
	lifetime, err := casDuration(in.Lifetime)
	if err != nil {
		return nil, nil, casInvalid("Invalid value at 'certificate.lifetime' (type.googleapis.com/google.protobuf.Duration), %q", in.Lifetime)
	}
	if in.CertificateTemplate != "" {
		return nil, nil, casNotFound(in.CertificateTemplate)
	}
	if in.RequestedNotBeforeTime != "" {
		return nil, nil, casFailedPrecondition("The CaPool's issuance policy does not allow requester specified not before time.")
	}

	certID := call.CertificateID
	if pool.Tier == GCPTierEnterprise {
		if certID == "" {
			return nil, nil, casInvalid("certificate_id is required for a CaPool in the Enterprise tier.")
		}
		if !casCertificateID.MatchString(certID) {
			return nil, nil, casInvalid("certificate_id %q must match [a-zA-Z0-9_-]{1,63}.", certID)
		}
		location := "projects/" + GCPProjectNumber(p.projectID) + "/locations/" + p.location + "/"
		for name := range c.Certificates {
			if strings.HasPrefix(name, location) && strings.HasSuffix(name, "/certificates/"+certID) {
				return nil, nil, casErr(http.StatusConflict, "ALREADY_EXISTS", "Resource '%s' already exists", p.certificateName(certID))
			}
		}
	} else {
		certID = "devops-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	}

	if pool.CAState != "ENABLED" {
		return nil, nil, casFailedPrecondition("There are no enabled CAs in the CaPool %s.", pool.Name)
	}
	if modes := pool.issuanceModes(); modes != nil {
		if call.Mode == "config" && !modes.AllowConfigBasedIssuance {
			return nil, nil, casFailedPrecondition("The CaPool %s does not allow config-based certificate issuance.", pool.Name)
		}
		if call.Mode == "pemCsr" && !modes.AllowCsrBasedIssuance {
			return nil, nil, casFailedPrecondition("The CaPool %s does not allow CSR-based certificate issuance.", pool.Name)
		}
	}

	req, e := casTemplate(in)
	if e != nil {
		return nil, nil, e
	}
	req.applyPolicy(pool.IssuancePolicy)
	if max := pool.maximumLifetime(); max > 0 && lifetime > max {
		lifetime = max
	}
	signer := c.signers[casSignerKey(pool)]
	now := time.Now().UTC().Truncate(time.Second)
	if until := signer.cert.NotAfter.Sub(now) + time.Second; lifetime > until {
		lifetime = until
	}
	leaf, leafPEM, err := signer.sign(req, now, lifetime, pool.Tier == GCPTierEnterprise)
	if err != nil {
		return nil, nil, casErr(http.StatusInternalServerError, "INTERNAL", "Internal error encountered.")
	}

	stamp := time.Now().UTC().Format(time.RFC3339Nano)
	cert := &GCPCASCertificate{
		Name:                       p.certificateName(certID),
		IssuerCertificateAuthority: pool.CertificateAuthority,
		Lifetime:                   in.Lifetime,
		SubjectMode:                in.SubjectMode,
		Config:                     in.Config,
		PemCsr:                     in.PemCsr,
		PemCertificate:             leafPEM,
		PemCertificateChain:        slices.Clone(pool.CACertificates),
		CertificateDescription:     casDescribe(leaf),
		Labels:                     in.Labels,
		CreateTime:                 stamp,
		UpdateTime:                 stamp,
	}
	if call.ValidateOnly {
		cert.PemCertificate, cert.PemCertificateChain = "", nil
		return cert, nil, nil
	}
	if pool.Tier == GCPTierEnterprise {
		c.Certificates[cert.Name] = cert
	}
	if call.RequestID != "" {
		c.created[call.RequestID] = cert
	}
	issued := &GCPCASCertificateIssued{Name: cert.Name, CertificateID: call.CertificateID, RequestID: call.RequestID, Serial: leaf.SerialNumber.Text(16)}
	if lost != nil {
		return nil, issued, lost
	}
	return cert, issued, nil
}

func (c *CAService) revoke(w http.ResponseWriter, r *http.Request) {
	id, method, _ := strings.Cut(r.PathValue("call"), ":")
	if method != "revoke" {
		gcpError(w, http.StatusNotFound, "NOT_FOUND", "The requested URL was not found on this server.")
		return
	}
	var in struct {
		Reason    string `json:"reason"`
		RequestID string `json:"requestId"`
	}
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	decodeErr := dec.Decode(&in)

	c.mu.Lock()
	p := c.pathOf(r)
	name := p.certificateName(id)
	call := GCPCASRevokeCall{Certificate: name, Reason: in.Reason, RequestID: in.RequestID}
	cert, revoked, e := c.revokeLocked(p, name, in.Reason, in.RequestID, decodeErr)
	var out GCPCASCertificate
	if e != nil {
		call.Status = e.httpStatus
	} else {
		call.Status, out = http.StatusOK, *cert
	}
	c.Revokes = append(c.Revokes, call)
	c.mu.Unlock()

	if revoked != nil {
		c.events.Publish(*revoked)
	}
	if e != nil {
		writeJSON(w, e.httpStatus, e.body())
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (c *CAService) revokeLocked(p casPath, name, reason, requestID string, decodeErr error) (*GCPCASCertificate, *GCPCASCertificateRevoked, *casStatus) {
	if e := c.access(p, GCPPermCertificatesUpdate, name); e != nil {
		return nil, nil, e
	}
	if decodeErr != nil {
		return nil, nil, casInvalid("Invalid JSON payload received. %v", decodeErr)
	}
	if !slices.Contains(casRevocationReasons, reason) {
		return nil, nil, casInvalid("Invalid value at 'reason' (type.googleapis.com/google.cloud.security.privateca.v1.RevocationReason), %q", reason)
	}
	if requestID != "" {
		if id, err := uuid.Parse(requestID); err != nil || id == uuid.Nil {
			return nil, nil, casInvalid("Invalid request_id %q: it must be a non-zero UUID.", requestID)
		}
		if first, ok := c.revoked[requestID]; ok && !c.RequestIDsExpire {
			return first, nil, nil
		}
	}
	cert, ok := c.Certificates[name]
	if !ok {
		return nil, nil, casNotFound(name)
	}
	if cert.RevocationDetails != nil {
		if c.RevokeRevokedSucceeds {
			return cert, nil, nil
		}
		return nil, nil, casFailedPrecondition("Certificate %s is already revoked.", name)
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	cert.RevocationDetails = &GCPRevocationDetails{RevocationState: reason, RevocationTime: now}
	cert.UpdateTime = now
	if requestID != "" {
		c.revoked[requestID] = cert
	}
	return cert, &GCPCASCertificateRevoked{Name: name, Reason: reason}, nil
}

func (p *GCPCaPool) issuanceModes() *GCPIssuanceModes {
	if p.IssuancePolicy == nil {
		return nil
	}
	return p.IssuancePolicy.AllowedIssuanceModes
}

func (p *GCPCaPool) maximumLifetime() time.Duration {
	if p.IssuancePolicy == nil || p.IssuancePolicy.MaximumLifetime == "" {
		return 0
	}
	d, _ := casDuration(p.IssuancePolicy.MaximumLifetime)
	return d
}

// casDuration reads a protobuf Duration in JSON: decimal seconds with an "s" suffix.
func casDuration(s string) (time.Duration, error) {
	raw, ok := strings.CutSuffix(s, "s")
	if !ok {
		return 0, errors.New("a duration ends in s")
	}
	secs, err := strconv.ParseFloat(raw, 64)
	if err != nil || secs <= 0 {
		return 0, errors.New("a duration is a positive number of seconds")
	}
	return time.Duration(secs * float64(time.Second)), nil
}

func casFormatDuration(d time.Duration) string {
	return strconv.FormatFloat(d.Seconds(), 'f', -1, 64) + "s"
}

// casRequest is what a create asks to be certified, before the pool's policy applies.
type casRequest struct {
	pub      crypto.PublicKey
	subject  pkix.Name
	dns      []string
	ips      []net.IP
	emails   []string
	uris     []*url.URL
	params   *GCPX509Parameters
	csrExts  []pkix.Extension
	keyUsage *GCPKeyUsage
	caOpts   *GCPCaOptions
}

var (
	oidKeyUsage    = asn1.ObjectIdentifier{2, 5, 29, 15}
	oidExtKeyUsage = asn1.ObjectIdentifier{2, 5, 29, 37}
)

func casTemplate(in casCertificateInput) (*casRequest, *casStatus) {
	if in.PemCsr != "" {
		csr, err := issuer.ParseCSR(in.PemCsr)
		if err != nil {
			return nil, casInvalid("The CSR could not be parsed: %v", err)
		}
		req := &casRequest{pub: csr.PublicKey, subject: csr.Subject, dns: csr.DNSNames, ips: csr.IPAddresses,
			emails: csr.EmailAddresses, uris: csr.URIs}
		for _, ext := range csr.Extensions {
			if ext.Id.Equal(oidKeyUsage) || ext.Id.Equal(oidExtKeyUsage) {
				req.csrExts = append(req.csrExts, ext)
			}
		}
		return req, nil
	}
	cfg := in.Config
	if cfg.SubjectConfig == nil {
		return nil, casInvalid("config.subject_config is required.")
	}
	if cfg.X509Config == nil {
		return nil, casInvalid("config.x509_config is required.")
	}
	if cfg.PublicKey == nil {
		return nil, casInvalid("config.public_key is required.")
	}
	if cfg.PublicKey.Format != "PEM" {
		return nil, casInvalid("Unsupported public key format %q.", cfg.PublicKey.Format)
	}
	raw, err := base64.StdEncoding.DecodeString(cfg.PublicKey.Key)
	if err != nil {
		if raw, err = base64.URLEncoding.DecodeString(cfg.PublicKey.Key); err != nil {
			return nil, casInvalid("Invalid value at 'certificate.config.public_key.key' (TYPE_BYTES), Base64 decoding failed")
		}
	}
	block, _ := pem.Decode(raw)
	if block == nil || block.Type != "PUBLIC KEY" {
		return nil, casInvalid("The public key is not a PEM encoded SubjectPublicKeyInfo.")
	}
	pub, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, casInvalid("The public key could not be parsed: %v", err)
	}
	req := &casRequest{pub: pub, params: cfg.X509Config, keyUsage: cfg.X509Config.KeyUsage, caOpts: cfg.X509Config.CaOptions}
	if s := cfg.SubjectConfig.Subject; s != nil {
		req.subject = s.name()
	}
	if sans := cfg.SubjectConfig.SubjectAltName; sans != nil {
		req.dns, req.emails = sans.DNSNames, sans.EmailAddresses
		for _, ip := range sans.IPAddresses {
			parsed := net.ParseIP(ip)
			if parsed == nil {
				return nil, casInvalid("Invalid IP address %q in subject_alt_name.", ip)
			}
			req.ips = append(req.ips, parsed)
		}
		for _, raw := range sans.URIs {
			u, err := url.Parse(raw)
			if err != nil {
				return nil, casInvalid("Invalid URI %q in subject_alt_name.", raw)
			}
			req.uris = append(req.uris, u)
		}
	}
	return req, nil
}

// applyPolicy applies what a pool's issuance policy does to a request without refusing
// it: discarding the identity it does not pass through and overwriting usages with its
// baseline values.
func (req *casRequest) applyPolicy(p *GCPIssuancePolicy) {
	if p == nil {
		return
	}
	if ic := p.IdentityConstraints; ic != nil {
		if !ic.AllowSubjectPassthrough {
			req.subject = pkix.Name{}
		}
		if !ic.AllowSubjectAltNamesPassthrough {
			req.dns, req.ips, req.emails, req.uris = nil, nil, nil, nil
		}
	}
	if b := p.BaselineValues; b != nil {
		if b.KeyUsage != nil {
			req.keyUsage, req.csrExts = b.KeyUsage, nil
		}
		if b.CaOptions != nil {
			req.caOpts = b.CaOptions
		}
	}
}

func (s *GCPSubject) name() pkix.Name {
	n := pkix.Name{CommonName: s.CommonName}
	for _, f := range []struct {
		v   string
		dst *[]string
	}{
		{s.CountryCode, &n.Country}, {s.Organization, &n.Organization}, {s.OrganizationalUnit, &n.OrganizationalUnit},
		{s.Locality, &n.Locality}, {s.Province, &n.Province}, {s.StreetAddress, &n.StreetAddress}, {s.PostalCode, &n.PostalCode},
	} {
		if f.v != "" {
			*f.dst = []string{f.v}
		}
	}
	return n
}

func casSubjectOf(n pkix.Name) GCPSubject {
	first := func(v []string) string {
		if len(v) == 0 {
			return ""
		}
		return v[0]
	}
	return GCPSubject{
		CommonName: n.CommonName, CountryCode: first(n.Country), Organization: first(n.Organization),
		OrganizationalUnit: first(n.OrganizationalUnit), Locality: first(n.Locality), Province: first(n.Province),
		StreetAddress: first(n.StreetAddress), PostalCode: first(n.PostalCode),
	}
}

func casDescribe(leaf *x509.Certificate) *GCPCertificateDescription {
	sans := GCPSubjectAltNames{DNSNames: leaf.DNSNames, EmailAddresses: leaf.EmailAddresses}
	for _, ip := range leaf.IPAddresses {
		sans.IPAddresses = append(sans.IPAddresses, ip.String())
	}
	for _, u := range leaf.URIs {
		sans.URIs = append(sans.URIs, u.String())
	}
	spki, _ := x509.MarshalPKIXPublicKey(leaf.PublicKey)
	d := &GCPCertificateDescription{
		SubjectDescription: GCPSubjectDescription{
			Subject:         casSubjectOf(leaf.Subject),
			SubjectAltName:  sans,
			HexSerialNumber: leaf.SerialNumber.Text(16),
			Lifetime:        casFormatDuration(leaf.NotAfter.Sub(leaf.NotBefore) + time.Second),
			NotBeforeTime:   leaf.NotBefore.UTC().Format(time.RFC3339),
			NotAfterTime:    leaf.NotAfter.UTC().Format(time.RFC3339),
		},
		PublicKey: GCPPublicKey{Format: "PEM", Key: base64.StdEncoding.EncodeToString(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: spki}))},
	}
	sum := sha256.Sum256(leaf.Raw)
	d.CertFingerprint.Sha256Hash = hex.EncodeToString(sum[:])
	return d
}

// casSigner is a pool's CA: an issuing CA under a root of its own, or a root alone.
// content is where Google publishes the CA's certificate and CRL, which every leaf
// names.
type casSigner struct {
	key     *ecdsa.PrivateKey
	cert    *x509.Certificate
	chain   []string
	content string
}

// casSignerKey keys a pool's CA by its shape too, so reseeding a pool as root-only or
// back gives it the CA of that shape while each keeps its keys.
func casSignerKey(pool *GCPCaPool) string {
	if pool.RootOnly {
		return pool.Name + "#root"
	}
	return pool.Name
}

func newCASSigner(pool string, rootOnly bool) (*casSigner, error) {
	sum := sha256.Sum256([]byte(pool))
	content := "http://privateca-content-" + hex.EncodeToString(sum[:4]) + ".storage.googleapis.com/" + hex.EncodeToString(sum[4:14])
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	if rootOnly {
		tmpl := &x509.Certificate{
			SerialNumber:          casSerial(),
			Subject:               pkix.Name{CommonName: "Fake CAS Root CA", Organization: []string{pool}},
			NotBefore:             time.Now().Add(-time.Hour),
			NotAfter:              time.Now().AddDate(10, 0, 0),
			KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
			BasicConstraintsValid: true,
			IsCA:                  true,
		}
		der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
		if err != nil {
			return nil, err
		}
		cert, err := x509.ParseCertificate(der)
		if err != nil {
			return nil, err
		}
		return &casSigner{key: key, cert: cert, chain: []string{issuer.PEM(der)}, content: content}, nil
	}
	root := issuer.New("Fake CAS Root CA")
	tmpl := &x509.Certificate{
		SerialNumber:          casSerial(),
		Subject:               pkix.Name{CommonName: "Fake CAS Issuing CA", Organization: []string{pool}},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().AddDate(5, 0, 0),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLenZero:        true,
	}
	der, err := root.Create(tmpl, &key.PublicKey)
	if err != nil {
		return nil, err
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	return &casSigner{key: key, cert: cert, chain: []string{issuer.PEM(der), root.RootPEM()}, content: content}, nil
}

func casSerial() *big.Int {
	n, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 159))
	return n.Add(n, big.NewInt(1))
}

// sign issues the leaf valid from notBefore for lifetime, whose last second is
// notBefore + lifetime - 1s, as Google reports it. Every leaf names where its issuer's
// certificate is published; only an Enterprise pool publishes a CRL.
func (s *casSigner) sign(req *casRequest, notBefore time.Time, lifetime time.Duration, crl bool) (*x509.Certificate, string, error) {
	tmpl := &x509.Certificate{
		SerialNumber:          casSerial(),
		Subject:               req.subject,
		DNSNames:              req.dns,
		IPAddresses:           req.ips,
		EmailAddresses:        req.emails,
		URIs:                  req.uris,
		NotBefore:             notBefore,
		NotAfter:              notBefore.Add(lifetime - time.Second),
		BasicConstraintsValid: true,
		ExtraExtensions:       req.csrExts,
		IssuingCertificateURL: []string{s.content + "/ca.crt"},
	}
	if crl {
		tmpl.CRLDistributionPoints = []string{s.content + "/crl.crl"}
	}
	if ku := req.keyUsage; ku != nil {
		if b := ku.BaseKeyUsage; b != nil {
			for _, bit := range []struct {
				on  bool
				use x509.KeyUsage
			}{
				{b.DigitalSignature, x509.KeyUsageDigitalSignature}, {b.ContentCommitment, x509.KeyUsageContentCommitment},
				{b.KeyEncipherment, x509.KeyUsageKeyEncipherment}, {b.DataEncipherment, x509.KeyUsageDataEncipherment},
				{b.KeyAgreement, x509.KeyUsageKeyAgreement}, {b.CertSign, x509.KeyUsageCertSign}, {b.CrlSign, x509.KeyUsageCRLSign},
				{b.EncipherOnly, x509.KeyUsageEncipherOnly}, {b.DecipherOnly, x509.KeyUsageDecipherOnly},
			} {
				if bit.on {
					tmpl.KeyUsage |= bit.use
				}
			}
		}
		if e := ku.ExtendedKeyUsage; e != nil {
			for _, u := range []struct {
				on  bool
				use x509.ExtKeyUsage
			}{
				{e.ServerAuth, x509.ExtKeyUsageServerAuth}, {e.ClientAuth, x509.ExtKeyUsageClientAuth},
				{e.CodeSigning, x509.ExtKeyUsageCodeSigning}, {e.EmailProtection, x509.ExtKeyUsageEmailProtection},
				{e.TimeStamping, x509.ExtKeyUsageTimeStamping}, {e.OcspSigning, x509.ExtKeyUsageOCSPSigning},
			} {
				if u.on {
					tmpl.ExtKeyUsage = append(tmpl.ExtKeyUsage, u.use)
				}
			}
		}
		for _, oid := range ku.UnknownExtendedKeyUsages {
			tmpl.UnknownExtKeyUsage = append(tmpl.UnknownExtKeyUsage, asn1.ObjectIdentifier(oid.ObjectIDPath))
		}
	}
	if o := req.caOpts; o != nil && o.IsCa != nil && *o.IsCa {
		tmpl.IsCA = true
		if o.MaxIssuerPathLength != nil {
			tmpl.MaxPathLen, tmpl.MaxPathLenZero = *o.MaxIssuerPathLength, *o.MaxIssuerPathLength == 0
		} else {
			tmpl.MaxPathLen = -1
		}
	}
	if req.params != nil {
		for _, ext := range req.params.AdditionalExtensions {
			value, err := base64.StdEncoding.DecodeString(ext.Value)
			if err != nil {
				return nil, "", err
			}
			tmpl.ExtraExtensions = append(tmpl.ExtraExtensions, pkix.Extension{Id: asn1.ObjectIdentifier(ext.ObjectID.ObjectIDPath), Critical: ext.Critical, Value: value})
		}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, s.cert, req.pub, s.key)
	if err != nil {
		return nil, "", err
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, "", err
	}
	return leaf, issuer.PEM(der), nil
}

func (c *CAService) Snapshot() ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return json.Marshal(struct {
		Pools                 map[string]*GCPCaPool         `json:"pools"`
		Certificates          map[string]*GCPCASCertificate `json:"certificates"`
		Creates               []GCPCASCreateCall            `json:"creates"`
		Revokes               []GCPCASRevokeCall            `json:"revokes"`
		Denied                []string                      `json:"denied,omitempty"`
		DisabledProjects      []string                      `json:"disabledProjects,omitempty"`
		FailCreates           *GCPCASFailure                `json:"failCreates,omitempty"`
		RevokeRevokedSucceeds bool                          `json:"revokeRevokedSucceeds,omitempty"`
		RequestIDsExpire      bool                          `json:"requestIdsExpire,omitempty"`
	}{c.Pools, c.Certificates, c.Creates, c.Revokes, c.Denied, c.DisabledProjects, c.FailCreates, c.RevokeRevokedSucceeds, c.RequestIDsExpire})
}

// Seed creates or replaces pools by name, adds denied permissions and disabled
// projects, and sets the failures and revoke answer to come.
func (c *CAService) Seed(raw []byte) error {
	var in struct {
		Pools                 map[string]*GCPCaPool `json:"pools"`
		Denied                []string              `json:"denied"`
		DisabledProjects      []string              `json:"disabledProjects"`
		FailCreates           *GCPCASFailure        `json:"failCreates"`
		RevokeRevokedSucceeds bool                  `json:"revokeRevokedSucceeds"`
		RequestIDsExpire      bool                  `json:"requestIdsExpire"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		return err
	}
	if f := in.FailCreates; f != nil && (f.Code < 400 || f.Code > 599) {
		return fmt.Errorf("gcp: failCreates code %d is not an error status", f.Code)
	}
	for name, pool := range in.Pools {
		if pool == nil || !casPoolName.MatchString(name) {
			return fmt.Errorf("gcp: %q is not a CA pool name, projects/<p>/locations/<l>/caPools/<pool>", name)
		}
		if pool.Tier == "" {
			pool.Tier = GCPTierEnterprise
		}
		if pool.Tier != GCPTierEnterprise && pool.Tier != GCPTierDevOps {
			return fmt.Errorf("gcp: pool %s has tier %q; it is ENTERPRISE or DEVOPS", name, pool.Tier)
		}
		if pool.CAState == "" {
			pool.CAState = "ENABLED"
		}
		if p := pool.IssuancePolicy; p != nil && p.MaximumLifetime != "" {
			if _, err := casDuration(p.MaximumLifetime); err != nil {
				return fmt.Errorf("gcp: pool %s maximumLifetime %q: %w", name, p.MaximumLifetime, err)
			}
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for name, pool := range in.Pools {
		pool.Name = name
		signer, ok := c.signers[casSignerKey(pool)]
		if !ok {
			var err error
			if signer, err = newCASSigner(name, pool.RootOnly); err != nil {
				return err
			}
			c.signers[casSignerKey(pool)] = signer
		}
		pool.CertificateAuthority = name + "/certificateAuthorities/fake-ca"
		pool.CACertificates = slices.Clone(signer.chain)
		c.Pools[name] = pool
	}
	for _, p := range in.Denied {
		if !slices.Contains(c.Denied, p) {
			c.Denied = append(c.Denied, p)
		}
	}
	for _, p := range in.DisabledProjects {
		if !slices.Contains(c.DisabledProjects, p) {
			c.DisabledProjects = append(c.DisabledProjects, p)
		}
	}
	if in.FailCreates != nil {
		c.FailCreates = in.FailCreates
	}
	if in.RevokeRevokedSucceeds {
		c.RevokeRevokedSucceeds = true
	}
	if in.RequestIDsExpire {
		c.RequestIDsExpire = true
	}
	return nil
}
