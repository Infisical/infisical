package aws

import (
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// AmazonIssuedValidityDays is how long a certificate ACM issues is valid.
const AmazonIssuedValidityDays = 198

// CertificateManager is one account's ACM certificates in one region, by ARN.
type CertificateManager struct {
	Policy
	Certificates map[string]*ACMCertificate `json:"certificates"`
	// RateLimits caps each action, such as ListCertificates, at that many requests per
	// second for this account and region, as ACM's quotas do; a call over it gets
	// ThrottlingException. An action not listed is never throttled.
	RateLimits map[string]float64 `json:"rateLimits,omitempty"`
	// LatencyMs delays every answer to an action by that many milliseconds.
	LatencyMs map[string]int `json:"latencyMs,omitempty"`
	// Outages makes the calls to an action that the outage covers answer 503
	// ServiceUnavailable, as ACM does while it is temporarily unavailable
	// (https://docs.aws.amazon.com/acm/latest/APIReference/CommonErrors.html).
	Outages map[string]ACMOutage `json:"outages,omitempty"`
	// ListPageSize, when set, is the most certificates one ListCertificates page returns,
	// even when MaxItems asks for more. ACM may return fewer than MaxItems and page with a
	// NextToken, so a test can make a listing page without seeding a thousand certificates.
	ListPageSize int `json:"listPageSize,omitempty"`
	// Invocations counts each action's calls once however many times the caller retried
	// them: the AWS SDKs number every attempt in the amz-sdk-request header, and only the
	// first attempt (or a request without the header) counts.
	Invocations map[string]int `json:"invocations,omitempty"`
	// NextValidityDays, when set, is how long the next certificate RequestCertificate
	// issues is valid instead of AmazonIssuedValidityDays, so a test can make one that is
	// already inside its renewal window. Renewals keep the usual validity.
	NextValidityDays int `json:"nextValidityDays,omitempty"`
	// HoldValidation keeps every requested certificate in PENDING_VALIDATION, as ACM does
	// until it sees the validation record, until a seed releases them.
	HoldValidation bool `json:"holdValidation,omitempty"`

	mu      sync.Mutex
	events  fakenet.Emitter
	h       handler
	buckets map[string]*rateBucket
}

// ACMQuotas are ACM's documented request rates per account and region for the calls
// certificate discovery makes (https://docs.aws.amazon.com/acm/latest/userguide/acm-limits.html).
var ACMQuotas = map[string]float64{"ListCertificates": 8, "DescribeCertificate": 10, "GetCertificate": 10}

type rateBucket struct {
	tokens float64
	at     time.Time
}

// ACMCertificate is an imported certificate or one ACM issued. PrivateKey is what was
// imported or generated; ACM never returns it except, encrypted, from ExportCertificate.
//
// Status is one of ACM's: ISSUED, EXPIRED, INACTIVE, REVOKED, PENDING_VALIDATION,
// VALIDATION_TIMED_OUT or FAILED. A seed sets it as it likes; the fake never moves a
// certificate to EXPIRED or INACTIVE by itself.
type ACMCertificate struct {
	ARN                     string             `json:"arn"`
	Type                    string             `json:"type"`
	Status                  string             `json:"status"`
	DomainName              string             `json:"domainName"`
	SubjectAlternativeNames []string           `json:"subjectAlternativeNames,omitempty"`
	KeyAlgorithm            string             `json:"keyAlgorithm"`
	Serial                  string             `json:"serial"`
	Certificate             string             `json:"certificate"`
	CertificateChain        string             `json:"certificateChain,omitempty"`
	PrivateKey              string             `json:"privateKey,omitempty"`
	Exportable              bool               `json:"exportable,omitempty"`
	Tags                    map[string]string  `json:"tags,omitempty"`
	Validation              []ValidationRecord `json:"validation,omitempty"`
	IdempotencyToken        string             `json:"idempotencyToken,omitempty"`
	NotBefore               time.Time          `json:"notBefore"`
	NotAfter                time.Time          `json:"notAfter"`
	ImportedAt              *time.Time         `json:"importedAt,omitempty"`
	Imports                 int                `json:"imports,omitempty"`
	// Renewals counts RenewCertificate calls that put a new body on the ARN.
	Renewals         int        `json:"renewals,omitempty"`
	RenewedAt        *time.Time `json:"renewedAt,omitempty"`
	RevokedAt        *time.Time `json:"revokedAt,omitempty"`
	RevocationReason string     `json:"revocationReason,omitempty"`
	// InUseBy is the ARNs of the AWS resources serving the certificate, such as load
	// balancers and CloudFront distributions, as DescribeCertificate reports them.
	InUseBy []string `json:"inUseBy,omitempty"`
	// KeyPairOrigin is AWS_MANAGED, CUSTOMER_PROVIDED or ACME. Empty means
	// CUSTOMER_PROVIDED for an imported certificate and AWS_MANAGED otherwise.
	// ListCertificates leaves ACME out unless asked for it.
	KeyPairOrigin string `json:"keyPairOrigin,omitempty"`
	// RootHierarchyType is N2_AMAZON_MANAGED or N2_SFG2_AMAZON_MANAGED for an Amazon N2
	// certificate and empty otherwise. ListCertificates leaves N2 certificates out unless
	// asked for them, and then lists only them.
	RootHierarchyType string `json:"rootHierarchyType,omitempty"`
	// WithholdBody makes GetCertificate refuse the certificate, which it otherwise
	// returns while ISSUED, EXPIRED, INACTIVE or REVOKED. AWS documents a refusal only
	// for a certificate not issued yet
	// (https://docs.aws.amazon.com/acm/latest/APIReference/API_GetCertificate.html), but
	// does not promise a body for EXPIRED, INACTIVE and REVOKED, so a test can model
	// either.
	WithholdBody bool `json:"withholdBody,omitempty"`
}

// ValidationRecord is the DNS record ACM asks for to prove control of a domain.
type ValidationRecord struct {
	DomainName string `json:"domainName"`
	Name       string `json:"name"`
	Type       string `json:"type"`
	Value      string `json:"value"`
}

const acmMaxList = 1000

// ACMOutage is which calls to one action an outage covers.
type ACMOutage string

const (
	// ACMOutageNone lifts an action's outage.
	ACMOutageNone ACMOutage = ""
	// ACMOutageEveryCall covers every call.
	ACMOutageEveryCall ACMOutage = "every-call"
	// ACMOutageLaterPages covers only the calls that carry a NextToken, so the first page
	// of a listing answers and the pages after it do not.
	ACMOutageLaterPages ACMOutage = "later-pages"
)

func (o ACMOutage) covers(c call) bool {
	switch o {
	case ACMOutageEveryCall:
		return true
	case ACMOutageLaterPages:
		var in struct{ NextToken string }
		return json.Unmarshal(c.body, &in) == nil && in.NextToken != ""
	}
	return false
}

// amazonCA is the issuing CA behind every certificate ACM issues, the same for every
// account as Amazon's is.
var amazonCA = struct {
	once  sync.Once
	root  *issuer
	inter *issuer
	err   error
}{}

func amazonIssuer() (*issuer, string, error) {
	amazonCA.once.Do(func() {
		amazonCA.root, amazonCA.err = newIssuer("Amazon Root CA 1", nil, "RSA_2048")
		if amazonCA.err == nil {
			amazonCA.inter, amazonCA.err = newIssuer("Amazon RSA 2048 M01", amazonCA.root, "RSA_2048")
		}
	})
	if amazonCA.err != nil {
		return nil, "", amazonCA.err
	}
	return amazonCA.inter, amazonCA.inter.Certificate + amazonCA.root.Certificate, nil
}

func newCertificateManager(svc service, events fakenet.Emitter) fakenet.Fake {
	m := &CertificateManager{Certificates: map[string]*ACMCertificate{}, events: events, buckets: map[string]*rateBucket{}}
	m.h = handler{svc: svc, mu: &m.mu, policy: func() *Policy { return &m.Policy }, admit: m.admit, actions: map[string]func(call) (any, *apiError){
		"ImportCertificate":      m.importCertificate,
		"RequestCertificate":     m.requestCertificate,
		"DescribeCertificate":    m.describeCertificate,
		"GetCertificate":         m.getCertificate,
		"ExportCertificate":      m.exportCertificate,
		"ListCertificates":       m.listCertificates,
		"DeleteCertificate":      m.deleteCertificate,
		"AddTagsToCertificate":   m.addTags,
		"ListTagsForCertificate": m.listTags,
		"RenewCertificate":       m.renewCertificate,
		"RevokeCertificate":      m.revokeCertificate,
	}}
	return m
}

func (m *CertificateManager) ServeHTTP(w http.ResponseWriter, r *http.Request) { m.h.serve(w, r) }

func (m *CertificateManager) Snapshot() ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return json.Marshal(struct {
		Policy
		Certificates map[string]*ACMCertificate `json:"certificates"`
		RateLimits   map[string]float64         `json:"rateLimits,omitempty"`
		LatencyMs    map[string]int             `json:"latencyMs,omitempty"`
		Outages      map[string]ACMOutage       `json:"outages,omitempty"`
		ListPageSize int                        `json:"listPageSize,omitempty"`
		Invocations  map[string]int             `json:"invocations,omitempty"`
	}{m.Policy, m.Certificates, m.RateLimits, m.LatencyMs, m.Outages, m.ListPageSize, m.Invocations})
}

// admit counts the call, refuses it during an outage that covers it, throttles it over
// the action's rate, with a bucket that holds one second of requests, and says how long
// to wait before answering it.
func (m *CertificateManager) admit(c call, r *http.Request) (time.Duration, *apiError) {
	action := c.action
	m.mu.Lock()
	defer m.mu.Unlock()
	if attempt := r.Header.Get("amz-sdk-request"); attempt == "" || strings.HasPrefix(attempt, "attempt=1;") {
		if m.Invocations == nil {
			m.Invocations = map[string]int{}
		}
		m.Invocations[action]++
	}
	if m.Outages[action].covers(c) {
		return 0, errf(http.StatusServiceUnavailable, "ServiceUnavailable", "The service is temporarily unavailable. Try again later.")
	}
	delay := time.Duration(m.LatencyMs[action]) * time.Millisecond
	rate := m.RateLimits[action]
	if rate <= 0 {
		return delay, nil
	}
	capacity := max(rate, 1)
	at := time.Now()
	b, ok := m.buckets[action]
	if !ok {
		b = &rateBucket{tokens: capacity, at: at}
		m.buckets[action] = b
	}
	b.tokens = min(capacity, b.tokens+at.Sub(b.at).Seconds()*rate)
	b.at = at
	if b.tokens < 1 {
		return 0, errf(http.StatusBadRequest, "ThrottlingException", "Rate exceeded")
	}
	b.tokens--
	return delay, nil
}

// Seed merges certificates someone else imported, keyed by any name, and deletes the
// ARNs listed as removed, as an operator would in the console. A seed without a body
// gets a self-signed one for its domain and SANs, on its key algorithm, valid between its
// notBefore and notAfter (an EXPIRED one defaults to having expired yesterday), and one
// without an ARN gets one in this region and account. A REVOKED one defaults to having
// been revoked just now for an UNSPECIFIED reason. It also sets the validity of the
// next requested certificate, holds or releases validation, sets or clears (with 0)
// per-action rate limits and latency, and sets or clears (with 0) the listing page cap.
func (m *CertificateManager) Seed(raw []byte) error {
	var in struct {
		Policy
		Certificates      map[string]*ACMCertificate `json:"certificates"`
		Removed           []string                   `json:"removedCertificates"`
		NextValidityDays  int                        `json:"nextValidityDays"`
		HoldValidation    bool                       `json:"holdValidation"`
		ReleaseValidation bool                       `json:"releaseValidation"`
		RateLimits        map[string]float64         `json:"rateLimits"`
		LatencyMs         map[string]int             `json:"latencyMs"`
		Outages           map[string]ACMOutage       `json:"outages"`
		ListPageSize      *int                       `json:"listPageSize"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.merge(in.Policy)
	for action, rate := range in.RateLimits {
		delete(m.buckets, action)
		if rate <= 0 {
			delete(m.RateLimits, action)
			continue
		}
		if m.RateLimits == nil {
			m.RateLimits = map[string]float64{}
		}
		m.RateLimits[action] = rate
	}
	for action, ms := range in.LatencyMs {
		if ms <= 0 {
			delete(m.LatencyMs, action)
			continue
		}
		if m.LatencyMs == nil {
			m.LatencyMs = map[string]int{}
		}
		m.LatencyMs[action] = ms
	}
	for action, outage := range in.Outages {
		if outage == ACMOutageNone {
			delete(m.Outages, action)
			continue
		}
		if m.Outages == nil {
			m.Outages = map[string]ACMOutage{}
		}
		m.Outages[action] = outage
	}
	if in.ListPageSize != nil {
		m.ListPageSize = max(*in.ListPageSize, 0)
	}
	if in.NextValidityDays > 0 {
		m.NextValidityDays = in.NextValidityDays
	}
	if in.HoldValidation {
		m.HoldValidation = true
	}
	if in.ReleaseValidation {
		m.releaseValidation()
	}
	for _, arn := range in.Removed {
		delete(m.Certificates, arn)
	}
	for _, c := range in.Certificates {
		if c.Status == "" {
			c.Status = "ISSUED"
		}
		if c.Certificate == "" {
			if err := seedBody(c); err != nil {
				return err
			}
		}
		parsed, err := parseCertificate(c.Certificate)
		if err != nil {
			return err
		}
		if c.ARN == "" {
			c.ARN = "arn:aws:acm:" + m.h.svc.region + ":" + AccountID(m.events.Scope()) + ":certificate/" + requestID()
		}
		if c.Type == "" {
			c.Type = "IMPORTED"
		}
		if c.Status == "REVOKED" {
			if c.RevokedAt == nil {
				at := now()
				c.RevokedAt = &at
			}
			if c.RevocationReason == "" {
				c.RevocationReason = "UNSPECIFIED"
			}
		}
		describeParsed(c, parsed)
		m.Certificates[c.ARN] = c
	}
	return nil
}

// seedBody makes up a self-signed body for a seeded certificate.
func seedBody(c *ACMCertificate) error {
	names := []string{c.DomainName}
	for _, n := range c.SubjectAlternativeNames {
		if !slices.Contains(names, n) {
			names = append(names, n)
		}
	}
	notBefore, notAfter := c.NotBefore, c.NotAfter
	if notAfter.IsZero() {
		notAfter = time.Now().AddDate(1, 0, 0)
		if c.Status == "EXPIRED" {
			notAfter = time.Now().AddDate(0, 0, -1)
		}
	}
	if notBefore.IsZero() {
		notBefore = time.Now().Add(-time.Hour)
		if yearBefore := notAfter.AddDate(-1, 0, 0); yearBefore.Before(notBefore) {
			notBefore = yearBefore
		}
	}
	keyAlg := c.KeyAlgorithm
	if keyAlg == "" {
		keyAlg = "RSA_2048"
	}
	var err error
	c.Certificate, c.PrivateKey, err = selfSignedLeaf(names, keyAlg, notBefore.UTC().Truncate(time.Second), notAfter.UTC().Truncate(time.Second))
	return err
}

func describeParsed(c *ACMCertificate, parsed *x509.Certificate) {
	c.Serial = colonSerial(parsed.SerialNumber)
	c.NotBefore, c.NotAfter = parsed.NotBefore.UTC(), parsed.NotAfter.UTC()
	c.KeyAlgorithm = keyAlgorithmOf(parsed.PublicKey)
	if c.DomainName == "" {
		c.DomainName = parsed.Subject.CommonName
		if c.DomainName == "" && len(parsed.DNSNames) > 0 {
			c.DomainName = parsed.DNSNames[0]
		}
	}
	if len(c.SubjectAlternativeNames) == 0 {
		c.SubjectAlternativeNames = parsed.DNSNames
	}
}

func acmNotFound(arn string) *apiError {
	return errf(http.StatusBadRequest, "ResourceNotFoundException", "Certificate with arn %s not found", arn)
}

func (m *CertificateManager) find(arn string) (*ACMCertificate, *apiError) {
	if arn == "" {
		return nil, errf(http.StatusBadRequest, "ValidationException", "1 validation error detected: Value null at 'certificateArn' failed to satisfy constraint: Member must not be null")
	}
	c, ok := m.Certificates[arn]
	if !ok {
		return nil, acmNotFound(arn)
	}
	return c, nil
}

func (m *CertificateManager) importCertificate(c call) (any, *apiError) {
	var in struct {
		CertificateArn   string
		Certificate      []byte
		PrivateKey       []byte
		CertificateChain []byte
		Tags             []tag
	}
	if err := decodeJSON(c, &in); err != nil {
		return nil, err
	}
	parsed, err := parseCertificate(string(in.Certificate))
	if err != nil {
		return nil, errf(http.StatusBadRequest, "ValidationException", "Could not validate the certificate with the certificate chain. %s", err)
	}
	key, err := parsePrivateKey(string(in.PrivateKey))
	if err != nil {
		return nil, errf(http.StatusBadRequest, "ValidationException", "The private key is not supported.")
	}
	if !samePublicKey(parsed.PublicKey, key.Public()) {
		return nil, errf(http.StatusBadRequest, "ValidationException", "The private key does not match the public key in the certificate.")
	}

	at := now()
	cert := &ACMCertificate{Type: "IMPORTED", Status: "ISSUED", Tags: map[string]string{}}
	reimport := in.CertificateArn != ""
	if reimport {
		existing, aErr := m.find(in.CertificateArn)
		if aErr != nil {
			return nil, aErr
		}
		if existing.Type != "IMPORTED" {
			return nil, errf(http.StatusBadRequest, "ValidationException", "Certificate %s is not an imported certificate and can't be reimported.", in.CertificateArn)
		}
		if len(in.Tags) > 0 {
			return nil, errf(http.StatusBadRequest, "ValidationException", "Tags can't be applied when reimporting a certificate.")
		}
		cert = existing
		cert.DomainName, cert.SubjectAlternativeNames = "", nil
	} else {
		cert.ARN = "arn:aws:acm:" + c.svc.region + ":" + c.account() + ":certificate/" + requestID()
		for _, t := range in.Tags {
			cert.Tags[t.Key] = t.Value
		}
	}
	keyPEM, kErr := encodeKey(key)
	if kErr != nil {
		return nil, errf(http.StatusBadRequest, "ValidationException", "The private key is not supported.")
	}
	cert.Certificate, cert.CertificateChain, cert.PrivateKey = string(in.Certificate), string(in.CertificateChain), keyPEM
	cert.ImportedAt = &at
	cert.Imports++
	describeParsed(cert, parsed)
	m.Certificates[cert.ARN] = cert
	m.events.Publish(CertificateImported{ACMCertificateDetail{ARN: cert.ARN, DomainName: cert.DomainName}, reimport})
	return map[string]any{"CertificateArn": cert.ARN}, nil
}

// releaseValidation issues every certificate held in PENDING_VALIDATION.
func (m *CertificateManager) releaseValidation() {
	m.HoldValidation = false
	for _, cert := range m.Certificates {
		if cert.Type == "AMAZON_ISSUED" && cert.Status == "PENDING_VALIDATION" {
			cert.Status = "ISSUED"
			m.events.Publish(CertificateIssued{ACMCertificateDetail{ARN: cert.ARN, DomainName: cert.DomainName}})
		}
	}
}

// requestCertificate issues straight away, so a caller polling for ISSUED never waits,
// unless validation is held. ExportCertificate still refuses until Route 53 serves every
// validation CNAME, so a caller that exports before writing the record fails as it would
// against ACM.
func (m *CertificateManager) requestCertificate(c call) (any, *apiError) {
	var in struct {
		DomainName              string
		SubjectAlternativeNames []string
		KeyAlgorithm            string
		ValidationMethod        string
		IdempotencyToken        string
		Options                 struct{ Export string }
		Tags                    []tag
	}
	if err := decodeJSON(c, &in); err != nil {
		return nil, err
	}
	if in.DomainName == "" {
		return nil, errf(http.StatusBadRequest, "ValidationException", "1 validation error detected: Value null at 'domainName' failed to satisfy constraint: Member must not be null")
	}
	if in.ValidationMethod != "" && in.ValidationMethod != "DNS" {
		return nil, errf(http.StatusBadRequest, "InvalidParameterException", "Only DNS validation is served")
	}
	if in.IdempotencyToken != "" {
		for _, existing := range m.Certificates {
			if existing.IdempotencyToken == in.IdempotencyToken && existing.Type == "AMAZON_ISSUED" {
				return map[string]any{"CertificateArn": existing.ARN}, nil
			}
		}
	}
	keyAlg := in.KeyAlgorithm
	if keyAlg == "" {
		keyAlg = "RSA_2048"
	}
	if !slices.Contains([]string{"RSA_2048", "EC_prime256v1", "EC_secp384r1"}, keyAlg) {
		return nil, errf(http.StatusBadRequest, "ValidationException", "Key algorithm %s is not supported for public certificates", keyAlg)
	}
	names := []string{in.DomainName}
	for _, n := range in.SubjectAlternativeNames {
		if !slices.Contains(names, n) {
			names = append(names, n)
		}
	}

	ca, chain, err := amazonIssuer()
	if err != nil {
		return nil, errf(http.StatusInternalServerError, "InternalFailure", "%v", err)
	}
	key, err := newKey(keyAlg)
	if err != nil {
		return nil, errf(http.StatusBadRequest, "ValidationException", "%v", err)
	}
	days := AmazonIssuedValidityDays
	if m.NextValidityDays > 0 {
		days, m.NextValidityDays = m.NextValidityDays, 0
	}
	leaf, leafPEM, err := ca.sign(key.Public(), pkix.Name{CommonName: in.DomainName}, names, days)
	if err != nil {
		return nil, errf(http.StatusInternalServerError, "InternalFailure", "%v", err)
	}
	keyPEM, err := encodeKey(key)
	if err != nil {
		return nil, errf(http.StatusInternalServerError, "InternalFailure", "%v", err)
	}

	cert := &ACMCertificate{
		ARN:              "arn:aws:acm:" + c.svc.region + ":" + c.account() + ":certificate/" + requestID(),
		Type:             "AMAZON_ISSUED",
		Status:           "ISSUED",
		Certificate:      leafPEM,
		CertificateChain: chain,
		PrivateKey:       keyPEM,
		Exportable:       in.Options.Export == "ENABLED",
		IdempotencyToken: in.IdempotencyToken,
		Tags:             map[string]string{},
	}
	for _, t := range in.Tags {
		cert.Tags[t.Key] = t.Value
	}
	for _, n := range names {
		token := strings.ReplaceAll(requestID(), "-", "")
		cert.Validation = append(cert.Validation, ValidationRecord{
			DomainName: n,
			Name:       "_" + token[:32] + "." + strings.TrimPrefix(n, "*.") + ".",
			Type:       "CNAME",
			Value:      "_" + token[:16] + token[16:32] + ".acm-validations.aws.",
		})
	}
	describeParsed(cert, leaf)
	m.Certificates[cert.ARN] = cert
	m.events.Publish(CertificateRequested{ACMCertificateDetail{ARN: cert.ARN, DomainName: cert.DomainName}})
	if m.HoldValidation {
		cert.Status = "PENDING_VALIDATION"
	} else {
		m.events.Publish(CertificateIssued{ACMCertificateDetail{ARN: cert.ARN, DomainName: cert.DomainName}})
	}
	return map[string]any{"CertificateArn": cert.ARN}, nil
}

// keyAlgorithmName is how ACM reports a key algorithm in its output, which spells it
// with a hyphen where the input enum has an underscore.
func keyAlgorithmName(alg string) string {
	if rest, ok := strings.CutPrefix(alg, "RSA_"); ok {
		return "RSA-" + rest
	}
	switch alg {
	case "EC_prime256v1":
		return "EC-prime256v1"
	case "EC_secp384r1":
		return "EC-secp384r1"
	case "EC_secp521r1":
		return "EC-secp521r1"
	}
	return alg
}

func (m *CertificateManager) describeCertificate(c call) (any, *apiError) {
	var in struct{ CertificateArn string }
	if err := decodeJSON(c, &in); err != nil {
		return nil, err
	}
	cert, aErr := m.find(in.CertificateArn)
	if aErr != nil {
		return nil, aErr
	}
	m.events.Publish(CertificateDescribed{ACMCertificateDetail{ARN: cert.ARN, DomainName: cert.DomainName}, cert.Status})
	out := map[string]any{
		"CertificateArn":          cert.ARN,
		"DomainName":              cert.DomainName,
		"SubjectAlternativeNames": cert.SubjectAlternativeNames,
		"Status":                  cert.Status,
		"Type":                    cert.Type,
		"KeyAlgorithm":            keyAlgorithmName(cert.KeyAlgorithm),
		"InUseBy":                 append([]string{}, cert.InUseBy...),
	}
	// ACM reports no serial or validity for a certificate it has not issued yet.
	if cert.Status != "PENDING_VALIDATION" {
		out["Serial"] = cert.Serial
		out["NotBefore"] = epoch(cert.NotBefore)
		out["NotAfter"] = epoch(cert.NotAfter)
	}
	if cert.ImportedAt != nil {
		out["ImportedAt"] = epoch(*cert.ImportedAt)
	}
	if cert.RenewedAt != nil {
		out["RenewalSummary"] = map[string]any{"RenewalStatus": "SUCCESS", "UpdatedAt": epoch(*cert.RenewedAt)}
	}
	if cert.RevokedAt != nil {
		out["RevokedAt"] = epoch(*cert.RevokedAt)
		out["RevocationReason"] = cert.RevocationReason
	}
	if cert.Type == "AMAZON_ISSUED" {
		out["Options"] = map[string]string{"Export": map[bool]string{true: "ENABLED", false: "DISABLED"}[cert.Exportable]}
		validationStatus := "SUCCESS"
		if cert.Status == "PENDING_VALIDATION" {
			validationStatus = "PENDING_VALIDATION"
		}
		dvos := make([]map[string]any, 0, len(cert.Validation))
		for _, v := range cert.Validation {
			dvos = append(dvos, map[string]any{
				"DomainName":       v.DomainName,
				"ValidationDomain": v.DomainName,
				"ValidationMethod": "DNS",
				"ValidationStatus": validationStatus,
				"ResourceRecord":   map[string]string{"Name": v.Name, "Type": v.Type, "Value": v.Value},
			})
		}
		out["DomainValidationOptions"] = dvos
	}
	return map[string]any{"Certificate": out}, nil
}

func (m *CertificateManager) getCertificate(c call) (any, *apiError) {
	var in struct{ CertificateArn string }
	if err := decodeJSON(c, &in); err != nil {
		return nil, err
	}
	cert, aErr := m.find(in.CertificateArn)
	if aErr != nil {
		return nil, aErr
	}
	if cert.WithholdBody || !slices.Contains([]string{"ISSUED", "EXPIRED", "INACTIVE", "REVOKED"}, cert.Status) {
		return nil, errf(http.StatusBadRequest, "RequestInProgressException", "Certificate %s is still in process", cert.ARN)
	}
	out := map[string]any{"Certificate": cert.Certificate}
	if cert.CertificateChain != "" {
		out["CertificateChain"] = cert.CertificateChain
	}
	return out, nil
}

func (m *CertificateManager) exportCertificate(c call) (any, *apiError) {
	var in struct {
		CertificateArn string
		Passphrase     []byte
	}
	if err := decodeJSON(c, &in); err != nil {
		return nil, err
	}
	cert, aErr := m.find(in.CertificateArn)
	if aErr != nil {
		return nil, aErr
	}
	if cert.Type == "IMPORTED" || (cert.Type == "AMAZON_ISSUED" && !cert.Exportable) {
		return nil, errf(http.StatusBadRequest, "ValidationException", "Certificate ARN: %s is not a private certificate", cert.ARN)
	}
	if cert.Status == "PENDING_VALIDATION" {
		return nil, errf(http.StatusBadRequest, "RequestInProgressException", "Certificate %s is still in process", cert.ARN)
	}
	for _, v := range cert.Validation {
		if !cnameServed(v.Name, v.Value) {
			return nil, errf(http.StatusBadRequest, "RequestInProgressException", "Certificate %s is still in process", cert.ARN)
		}
	}
	if len(in.Passphrase) < 4 || len(in.Passphrase) > 128 {
		return nil, errf(http.StatusBadRequest, "ValidationException", "1 validation error detected: Value at 'passphrase' failed to satisfy constraint: Member must have length between 4 and 128")
	}
	encrypted, err := encryptPrivateKey(cert.PrivateKey, in.Passphrase)
	if err != nil {
		return nil, errf(http.StatusInternalServerError, "InternalFailure", "%v", err)
	}
	m.events.Publish(CertificateExported{ACMCertificateDetail{ARN: cert.ARN, DomainName: cert.DomainName}})
	return map[string]any{"Certificate": cert.Certificate, "CertificateChain": cert.CertificateChain, "PrivateKey": encrypted}, nil
}

var (
	acmKeyPairOrigins     = []string{"AWS_MANAGED", "ACME", "CUSTOMER_PROVIDED"}
	acmRootHierarchyTypes = []string{"N2_AMAZON_MANAGED", "N2_SFG2_AMAZON_MANAGED"}
)

func keyPairOriginOf(cert *ACMCertificate) string {
	switch {
	case cert.KeyPairOrigin != "":
		return cert.KeyPairOrigin
	case cert.Type == "IMPORTED":
		return "CUSTOMER_PROVIDED"
	}
	return "AWS_MANAGED"
}

// listCertificates filters the way ACM does by default: only RSA_1024 and RSA_2048 keys,
// no ACME certificates, and no Amazon N2 certificates. Asking for N2 root hierarchy types
// lists only those.
func (m *CertificateManager) listCertificates(c call) (any, *apiError) {
	var in struct {
		CertificateStatuses       []string
		CertificateKeyPairOrigins []string
		RootHierarchyTypes        []string
		Includes                  struct{ KeyTypes []string }
		MaxItems                  int
		NextToken                 string
	}
	if err := decodeJSON(c, &in); err != nil {
		return nil, err
	}
	if in.MaxItems < 0 || in.MaxItems > acmMaxList {
		return nil, errf(http.StatusBadRequest, "ValidationException",
			"1 validation error detected: Value '%d' at 'maxItems' failed to satisfy constraint: Member must have value between 1 and %d", in.MaxItems, acmMaxList)
	}
	for _, o := range in.CertificateKeyPairOrigins {
		if !slices.Contains(acmKeyPairOrigins, o) {
			return nil, errf(http.StatusBadRequest, "ValidationException",
				"1 validation error detected: Value '[%s]' at 'certificateKeyPairOrigins' failed to satisfy constraint: Member must satisfy enum value set: [%s]", o, strings.Join(acmKeyPairOrigins, ", "))
		}
	}
	for _, h := range in.RootHierarchyTypes {
		if !slices.Contains(acmRootHierarchyTypes, h) {
			return nil, errf(http.StatusBadRequest, "ValidationException",
				"1 validation error detected: Value '[%s]' at 'rootHierarchyTypes' failed to satisfy constraint: Member must satisfy enum value set: [%s]", h, strings.Join(acmRootHierarchyTypes, ", "))
		}
	}
	keyTypes := in.Includes.KeyTypes
	if len(keyTypes) == 0 {
		keyTypes = []string{"RSA_1024", "RSA_2048"}
	}
	origins := in.CertificateKeyPairOrigins
	if len(origins) == 0 {
		origins = []string{"AWS_MANAGED", "CUSTOMER_PROVIDED"}
	}
	limit := in.MaxItems
	if limit == 0 {
		limit = acmMaxList
	}
	if m.ListPageSize > 0 {
		limit = min(limit, m.ListPageSize)
	}
	arns := make([]string, 0, len(m.Certificates))
	for arn, cert := range m.Certificates {
		if len(in.CertificateStatuses) > 0 && !slices.Contains(in.CertificateStatuses, cert.Status) {
			continue
		}
		if !slices.Contains(keyTypes, cert.KeyAlgorithm) {
			continue
		}
		if !slices.Contains(origins, keyPairOriginOf(cert)) {
			continue
		}
		if len(in.RootHierarchyTypes) > 0 {
			if !slices.Contains(in.RootHierarchyTypes, cert.RootHierarchyType) {
				continue
			}
		} else if cert.RootHierarchyType != "" {
			continue
		}
		arns = append(arns, arn)
	}
	sort.Strings(arns)
	start := 0
	if in.NextToken != "" {
		n, err := strconv.Atoi(in.NextToken)
		if err != nil || n < 0 || n > len(arns) {
			return nil, errf(http.StatusBadRequest, "InvalidArgsException", "The nextToken is invalid.")
		}
		start = n
	}
	end := min(start+limit, len(arns))
	summaries := make([]map[string]any, 0, end-start)
	for _, arn := range arns[start:end] {
		cert := m.Certificates[arn]
		summary := map[string]any{
			"CertificateArn":           cert.ARN,
			"DomainName":               cert.DomainName,
			"Status":                   cert.Status,
			"Type":                     cert.Type,
			"KeyAlgorithm":             keyAlgorithmName(cert.KeyAlgorithm),
			"CertificateKeyPairOrigin": keyPairOriginOf(cert),
			"InUse":                    len(cert.InUseBy) > 0,
		}
		if cert.Status != "PENDING_VALIDATION" {
			summary["NotBefore"] = epoch(cert.NotBefore)
			summary["NotAfter"] = epoch(cert.NotAfter)
		}
		if cert.RootHierarchyType != "" {
			summary["RootHierarchyType"] = cert.RootHierarchyType
		}
		if cert.RevokedAt != nil {
			summary["RevokedAt"] = epoch(*cert.RevokedAt)
		}
		summaries = append(summaries, summary)
	}
	out := map[string]any{"CertificateSummaryList": summaries}
	if end < len(arns) {
		out["NextToken"] = strconv.Itoa(end)
	}
	return out, nil
}

func (m *CertificateManager) deleteCertificate(c call) (any, *apiError) {
	var in struct{ CertificateArn string }
	if err := decodeJSON(c, &in); err != nil {
		return nil, err
	}
	cert, aErr := m.find(in.CertificateArn)
	if aErr != nil {
		return nil, aErr
	}
	delete(m.Certificates, cert.ARN)
	m.events.Publish(CertificateDeleted{ACMCertificateDetail{ARN: cert.ARN, DomainName: cert.DomainName}, time.Now()})
	return nil, nil
}

func (m *CertificateManager) addTags(c call) (any, *apiError) {
	var in struct {
		CertificateArn string
		Tags           []tag
	}
	if err := decodeJSON(c, &in); err != nil {
		return nil, err
	}
	cert, aErr := m.find(in.CertificateArn)
	if aErr != nil {
		return nil, aErr
	}
	if cert.Tags == nil {
		cert.Tags = map[string]string{}
	}
	for _, t := range in.Tags {
		cert.Tags[t.Key] = t.Value
	}
	m.events.Publish(CertificateTagged{ACMCertificateDetail{ARN: cert.ARN, DomainName: cert.DomainName}})
	return nil, nil
}

func (m *CertificateManager) listTags(c call) (any, *apiError) {
	var in struct{ CertificateArn string }
	if err := decodeJSON(c, &in); err != nil {
		return nil, err
	}
	cert, aErr := m.find(in.CertificateArn)
	if aErr != nil {
		return nil, aErr
	}
	return map[string]any{"Tags": tagList(cert.Tags)}, nil
}
