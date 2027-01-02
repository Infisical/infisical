package models

import (
	"bytes"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"net"
	"net/url"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"golang.org/x/text/unicode/norm"

	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// TLSCertSettings is what TLS Certificate Auth stores beside the access token policy.
type TLSCertSettings struct {
	// EncryptedCACertificate is encrypted under the organization's data key.
	EncryptedCACertificate []byte
	// AllowedCommonNames is comma separated; nil does not restrict.
	AllowedCommonNames *string
	// AllowedSubjectAltNames holds entries such as "DNS:host" or "URI:spiffe://..."; nil does not
	// restrict.
	AllowedSubjectAltNames []string
	// VerifyChain off: the configured CA must have issued the client certificate directly. On: it
	// is a trust anchor the presented intermediates chain up to.
	VerifyChain            bool
	BindTokenToCertificate bool
}

type TLSCertAuthRecord struct {
	mi.AuthMethodRecord
	TLSCertSettings
}

// TLSCertAuth is an identity's TLS Certificate Auth config: the CA a client certificate must
// chain to, and the names it may carry.
type TLSCertAuth struct {
	rec TLSCertAuthRecord
}

func NewTLSCertAuth(identityID uuid.UUID, policy mi.AccessTokenPolicy, s TLSCertSettings, now time.Time) *TLSCertAuth {
	if len(s.AllowedSubjectAltNames) == 0 {
		s.AllowedSubjectAltNames = nil
	}
	return &TLSCertAuth{rec: TLSCertAuthRecord{AuthMethodRecord: newBase(identityID, policy, now), TLSCertSettings: s}}
}

func RestoreTLSCertAuth(rec *TLSCertAuthRecord) *TLSCertAuth { return &TLSCertAuth{rec: *rec} }

func (a *TLSCertAuth) Record() TLSCertAuthRecord {
	rec := a.rec
	rec.AllowedSubjectAltNames = slices.Clone(rec.AllowedSubjectAltNames)
	return rec
}
func (a *TLSCertAuth) ID() uuid.UUID                  { return a.rec.ID }
func (a *TLSCertAuth) IdentityID() uuid.UUID          { return a.rec.IdentityID }
func (a *TLSCertAuth) Policy() mi.AccessTokenPolicy   { return mi.RestoreAccessTokenPolicy(a.rec.Policy) }
func (a *TLSCertAuth) EncryptedCACertificate() []byte { return a.rec.EncryptedCACertificate }

// TLSCertChanges is a partial update: a nil field keeps its value. The allow lists are cleared
// with their Clear flag.
type TLSCertChanges struct {
	EncryptedCACertificate      []byte
	AllowedCommonNames          *string
	ClearAllowedCommonNames     bool
	AllowedSubjectAltNames      []string
	ClearAllowedSubjectAltNames bool
	VerifyChain                 *bool
	BindTokenToCertificate      *bool
}

// Update reports whether it turns certificate binding on: tokens issued before carry no
// certificate claim, so they must not outlive the change.
func (a *TLSCertAuth) Update(c *TLSCertChanges, policy mi.AccessTokenPolicy) (turnsBindingOn bool) {
	turnsBindingOn = c.BindTokenToCertificate != nil && *c.BindTokenToCertificate && !a.rec.BindTokenToCertificate
	a.rec.Policy = policy.Record()
	if c.EncryptedCACertificate != nil {
		a.rec.EncryptedCACertificate = c.EncryptedCACertificate
	}
	switch {
	case c.ClearAllowedCommonNames:
		a.rec.AllowedCommonNames = nil
	case c.AllowedCommonNames != nil:
		a.rec.AllowedCommonNames = c.AllowedCommonNames
	}
	switch {
	case c.ClearAllowedSubjectAltNames || (c.AllowedSubjectAltNames != nil && len(c.AllowedSubjectAltNames) == 0):
		a.rec.AllowedSubjectAltNames = nil
	case c.AllowedSubjectAltNames != nil:
		a.rec.AllowedSubjectAltNames = c.AllowedSubjectAltNames
	}
	if c.VerifyChain != nil {
		a.rec.VerifyChain = *c.VerifyChain
	}
	if c.BindTokenToCertificate != nil {
		a.rec.BindTokenToCertificate = *c.BindTokenToCertificate
	}
	return turnsBindingOn
}

var allWhitespace = regexp.MustCompile(`\s+`)

// IsSameCACertificate ignores whitespace: a re-wrapped PEM is not a different CA.
func IsSameCACertificate(a, b string) bool {
	return allWhitespace.ReplaceAllString(a, "") == allWhitespace.ReplaceAllString(b, "")
}

func parsePEMCertificate(certificate string) (*x509.Certificate, error) {
	block, _ := pem.Decode([]byte(certificate))
	if block == nil {
		return nil, errutil.BadRequest("not a PEM-encoded certificate")
	}
	return x509.ParseCertificate(block.Bytes)
}

// IsReadableCACertificate is the shape check a request's CA certificate must pass.
func IsReadableCACertificate(caCertificate string) bool {
	_, err := parsePEMCertificate(caCertificate)
	return err == nil
}

// AssertCACertificateUsable refuses a CA at configuration rather than at every login it would
// deny. Only conditions that can never authenticate anyone belong here: a not yet valid CA is
// allowed, since an operator may be pre-provisioning the next CA in a rotation.
func AssertCACertificateUsable(caCertificate string, now time.Time) error {
	ca, err := parsePEMCertificate(caCertificate)
	if err != nil {
		return errutil.BadRequest("CA certificate could not be read. Provide a PEM-encoded X.509 certificate.")
	}
	if ca.NotAfter.Before(now) {
		return errutil.BadRequest("CA certificate expired on %s. Provide a CA certificate that is still valid.",
			ca.NotAfter.UTC().Format("2006-01-02T15:04:05.000Z"))
	}
	if !permitsClientAuth(ca) {
		return errutil.BadRequest("CA certificate's extended key usage does not include client authentication, so no certificate it issues could be used to log in. Provide a CA certificate that permits client authentication.")
	}
	return nil
}

// TLSCertificateRefusal is why a presented certificate may not log in. ReasonCode values are
// frozen: they reach the failed login audit logs.
type TLSCertificateRefusal struct {
	ReasonCode string
	Message    string
}

var chainFailureMessages = map[string]string{
	"ca_verification_failed":               "Access denied: Certificate chain could not be validated against the provided CA.",
	"certificate_expired":                  "Access denied: Certificate has expired.",
	"certificate_not_yet_valid":            "Access denied: Certificate not yet valid.",
	"issuer_certificate_expired":           "Access denied: A CA certificate that issued the client certificate has expired.",
	"issuer_certificate_not_yet_valid":     "Access denied: A CA certificate that issued the client certificate is not yet valid.",
	"issuer_client_auth_usage_not_allowed": "Access denied: A CA in the certificate chain is not permitted to issue client authentication certificates.",
	"name_constraint_violation":            "Access denied: The client certificate's name is outside the namespace its issuing CA is permitted to certify.",
	"path_length_exceeded":                 "Access denied: The certificate chain has more intermediate CAs than a CA in it permits.",
}

const noIntermediatesHint = " No intermediate certificates were forwarded with the client certificate. If an intermediate CA issued it, the proxy must forward the intermediates too."

var pemCertificateBlock = regexp.MustCompile(`(?s)-{5}BEGIN CERTIFICATE-{5}.*?-{5}END CERTIFICATE-{5}`)

// VerifyClientCertificate checks the presented chain (the client certificate header, which a
// TLS-terminating proxy percent-encodes) against the configured CA, then the certificate's key
// usage and names. A header that will not decode or carries no certificate is an error (400);
// every other failure is a refusal.
func (a *TLSCertAuth) VerifyClientCertificate(caCertificate, presented string, now time.Time) (*x509.Certificate, *TLSCertificateRefusal, error) {
	decoded, err := url.PathUnescape(presented)
	if err != nil {
		return nil, nil, errutil.BadRequest("Malformed client certificate header: the value is not valid URL-encoded data. The TLS-terminating proxy must URL-encode the certificate chain it forwards.")
	}
	pems := pemCertificateBlock.FindAllString(decoded, -1)
	if len(pems) == 0 {
		return nil, nil, errutil.BadRequest("Missing client certificate")
	}
	leaf, err := parsePEMCertificate(pems[0])
	if err != nil {
		return nil, &TLSCertificateRefusal{"certificate_decode_failed", "Access denied: the client certificate could not be decoded."}, nil //nolint:nilerr // the failure is the answer, not an error
	}
	ca, err := parsePEMCertificate(caCertificate)
	if err != nil {
		return nil, nil, errutil.InternalServer("Stored CA certificate could not be read").WithErr(err)
	}

	var reason string
	if a.rec.VerifyChain {
		intermediates := make([]*x509.Certificate, 0, len(pems)-1)
		for _, block := range pems[1:] {
			intermediate, err := parsePEMCertificate(block)
			if err != nil {
				return nil, &TLSCertificateRefusal{"certificate_decode_failed", "Access denied: a CA certificate in the presented chain could not be decoded."}, nil //nolint:nilerr // the failure is the answer, not an error
			}
			intermediates = append(intermediates, intermediate)
		}
		if reason = verifyChainToAnchor(leaf, intermediates, ca, now); reason != "" {
			message := chainFailureMessages[reason]
			if reason == "ca_verification_failed" && len(intermediates) == 0 {
				message += noIntermediatesHint
			}
			return nil, &TLSCertificateRefusal{reason, message}, nil
		}
	} else if reason = verifyDirectlyIssued(leaf, ca, now); reason != "" {
		message := chainFailureMessages[reason]
		if reason == "ca_verification_failed" {
			message = "Access denied: Certificate not issued by the provided CA."
		}
		return nil, &TLSCertificateRefusal{reason, message}, nil
	}

	// IsCA covers certificates marked CA:TRUE; the raw comparison also covers a self-signed CA
	// that omits basic constraints.
	if mayIssue(leaf) || bytes.Equal(leaf.Raw, ca.Raw) {
		return nil, &TLSCertificateRefusal{"ca_certificate_not_allowed", "Access denied: a CA certificate cannot be used as a client certificate."}, nil
	}
	if !permitsClientAuth(leaf) {
		return nil, &TLSCertificateRefusal{"client_auth_usage_not_allowed", "Access denied: the client certificate is not valid for client authentication."}, nil
	}
	if names := a.rec.AllowedCommonNames; names != nil && *names != "" {
		if !slices.Contains(strings.Split(*names, ","), leaf.Subject.CommonName) {
			return nil, &TLSCertificateRefusal{"common_name_not_allowed", "Access denied: TLS Certificate Auth common name not allowed."}, nil
		}
	}
	if len(a.rec.AllowedSubjectAltNames) > 0 && !isSubjectAltNameAllowed(a.rec.AllowedSubjectAltNames, leaf) {
		return nil, &TLSCertificateRefusal{"subject_alt_name_not_allowed", "Access denied: TLS Certificate Auth subject alternative name not allowed."}, nil
	}
	return leaf, nil, nil
}

// ConfirmationFor is the token's binding (x5t#S256) to the certificate it logged in with, when
// the config asks for one.
func (a *TLSCertAuth) ConfirmationFor(certificate *x509.Certificate) map[string]string {
	if !a.rec.BindTokenToCertificate {
		return nil
	}
	sum := sha256.Sum256(certificate.Raw)
	return map[string]string{"x5t#S256": base64.RawURLEncoding.EncodeToString(sum[:])}
}

// permitsClientAuth: a certificate without an extended key usage extension is unrestricted.
func permitsClientAuth(cert *x509.Certificate) bool {
	if len(cert.ExtKeyUsage) == 0 && len(cert.UnknownExtKeyUsage) == 0 {
		return true
	}
	return slices.Contains(cert.ExtKeyUsage, x509.ExtKeyUsageClientAuth) || slices.Contains(cert.ExtKeyUsage, x509.ExtKeyUsageAny)
}

// mayIssue is RFC 5280 6.1.4 (k) and (n): basic constraints assert CA, and a key usage extension,
// when present, includes certificate signing.
func mayIssue(cert *x509.Certificate) bool {
	return cert.BasicConstraintsValid && cert.IsCA && (cert.KeyUsage == 0 || cert.KeyUsage&x509.KeyUsageCertSign != 0)
}

func issuedBy(child, issuer *x509.Certificate) bool {
	return bytes.Equal(child.RawIssuer, issuer.RawSubject) &&
		issuer.CheckSignature(child.SignatureAlgorithm, child.RawTBSCertificate, child.Signature) == nil
}

func validityFailure(cert *x509.Certificate, now time.Time, isIssuer bool) string {
	switch {
	case now.Before(cert.NotBefore) && isIssuer:
		return "issuer_certificate_not_yet_valid"
	case now.Before(cert.NotBefore):
		return "certificate_not_yet_valid"
	case now.After(cert.NotAfter) && isIssuer:
		return "issuer_certificate_expired"
	case now.After(cert.NotAfter):
		return "certificate_expired"
	}
	return ""
}

func issuerFailure(issuer *x509.Certificate, now time.Time) string {
	if reason := validityFailure(issuer, now, true); reason != "" {
		return reason
	}
	if !permitsClientAuth(issuer) {
		return "issuer_client_auth_usage_not_allowed"
	}
	return ""
}

// verifyDirectlyIssued returns the reason code the CA did not directly issue a usable leaf, or "".
func verifyDirectlyIssued(leaf, ca *x509.Certificate, now time.Time) string {
	if !issuedBy(leaf, ca) {
		return "ca_verification_failed"
	}
	if reason := validityFailure(leaf, now, false); reason != "" {
		return reason
	}
	if reason := issuerFailure(ca, now); reason != "" {
		return reason
	}
	return nameConstraintFailure([]*x509.Certificate{leaf, ca})
}

const (
	maxCandidatePaths  = 8
	maxSearchPathSteps = 2000
)

// verifyChainToAnchor builds paths from the leaf through the presented intermediates up to the
// trust anchor, so an issuer can rotate beneath a stable root, and accepts the first (shortest)
// path that satisfies path length and name constraints. The search is capped so a crafted bundle
// cannot make a login expensive.
func verifyChainToAnchor(leaf *x509.Certificate, presented []*x509.Certificate, anchor *x509.Certificate, now time.Time) string {
	if reason := validityFailure(leaf, now, false); reason != "" {
		return reason
	}
	var candidates []*x509.Certificate
	for _, cert := range presented {
		isDuplicate := slices.ContainsFunc(candidates, func(seen *x509.Certificate) bool { return bytes.Equal(seen.Raw, cert.Raw) })
		if !isDuplicate && !bytes.Equal(cert.Raw, anchor.Raw) {
			candidates = append(candidates, cert)
		}
	}

	var complete [][]*x509.Certificate
	steps, pruned := 0, ""
	var explore func(current *x509.Certificate, path []*x509.Certificate)
	explore = func(current *x509.Certificate, path []*x509.Certificate) {
		if len(complete) >= maxCandidatePaths || steps >= maxSearchPathSteps {
			return
		}
		steps++
		if bytes.Equal(current.Raw, anchor.Raw) {
			complete = append(complete, path)
			return
		}
		if mayIssue(anchor) && issuedBy(current, anchor) {
			if reason := issuerFailure(anchor, now); reason != "" {
				if pruned == "" {
					pruned = reason
				}
			} else {
				complete = append(complete, append(slices.Clone(path), anchor))
			}
		}
		for _, candidate := range candidates {
			if slices.Contains(path, candidate) || !mayIssue(candidate) || !issuedBy(current, candidate) {
				continue
			}
			if reason := issuerFailure(candidate, now); reason != "" {
				if pruned == "" {
					pruned = reason
				}
				continue
			}
			explore(candidate, append(slices.Clone(path), candidate))
		}
	}
	explore(leaf, []*x509.Certificate{leaf})

	if len(complete) == 0 {
		if pruned != "" {
			return pruned
		}
		return "ca_verification_failed"
	}
	sort.SliceStable(complete, func(i, j int) bool { return len(complete[i]) < len(complete[j]) })
	first := ""
	for _, path := range complete {
		reason := pathLengthFailure(path)
		if reason == "" {
			reason = nameConstraintFailure(path)
		}
		if reason == "" {
			return ""
		}
		if first == "" {
			first = reason
		}
	}
	return first
}

// pathLengthFailure applies RFC 5280 6.1.4 (l)/(m): pathLenConstraint caps how many
// non-self-issued CA certificates may follow a CA on the path. path is leaf first, anchor last.
func pathLengthFailure(path []*x509.Certificate) string {
	issuers := path[1:]
	for i, issuer := range issuers {
		hasPathLen := issuer.BasicConstraintsValid && (issuer.MaxPathLen > 0 || issuer.MaxPathLenZero)
		if !hasPathLen {
			continue
		}
		below := 0
		for _, cert := range issuers[:i] {
			if !bytes.Equal(cert.RawSubject, cert.RawIssuer) {
				below++
			}
		}
		if below > issuer.MaxPathLen {
			return "path_length_exceeded"
		}
	}
	return ""
}

// nameConstraintFailure checks every certificate below a constraining CA against that CA's
// permitted and excluded subtrees (RFC 5280 4.2.1.10). path is leaf first, anchor last.
func nameConstraintFailure(path []*x509.Certificate) string {
	for i := 1; i < len(path); i++ {
		for _, below := range path[:i] {
			if !namesWithinConstraints(below, path[i]) {
				return "name_constraint_violation"
			}
		}
	}
	return ""
}

func namesWithinConstraints(cert, ca *x509.Certificate) bool {
	within := func(names, permitted, excluded []string, matches func(name, constraint string) bool) bool {
		for _, name := range names {
			if slices.ContainsFunc(excluded, func(c string) bool { return matches(name, c) }) {
				return false
			}
			if len(permitted) > 0 && !slices.ContainsFunc(permitted, func(c string) bool { return matches(name, c) }) {
				return false
			}
		}
		return true
	}
	uriHosts := make([]string, len(cert.URIs))
	for i, uri := range cert.URIs {
		uriHosts[i] = uri.Hostname()
	}
	if !within(cert.DNSNames, ca.PermittedDNSDomains, ca.ExcludedDNSDomains, dnsWithin) ||
		!within(cert.EmailAddresses, ca.PermittedEmailAddresses, ca.ExcludedEmailAddresses, emailWithin) ||
		!within(uriHosts, ca.PermittedURIDomains, ca.ExcludedURIDomains, uriHostWithin) {
		return false
	}
	for _, ip := range cert.IPAddresses {
		inRange := func(r *net.IPNet) bool { return r.Contains(ip) }
		if slices.ContainsFunc(ca.ExcludedIPRanges, inRange) ||
			(len(ca.PermittedIPRanges) > 0 && !slices.ContainsFunc(ca.PermittedIPRanges, inRange)) {
			return false
		}
	}
	return true
}

func dnsWithin(name, constraint string) bool {
	name, constraint = strings.ToLower(name), strings.ToLower(constraint)
	if constraint == "" || name == constraint {
		return true
	}
	return strings.HasSuffix(name, "."+strings.TrimPrefix(constraint, "."))
}

// uriHostWithin: a constraint with a leading period matches subdomains only, otherwise the host.
func uriHostWithin(host, constraint string) bool {
	host, constraint = strings.ToLower(host), strings.ToLower(constraint)
	if strings.HasPrefix(constraint, ".") {
		return strings.HasSuffix(host, constraint)
	}
	return host == constraint
}

// emailWithin: a constraint is a mailbox, a host, or (leading period) a domain.
func emailWithin(address, constraint string) bool {
	address, constraint = strings.ToLower(address), strings.ToLower(constraint)
	if strings.Contains(constraint, "@") {
		return address == constraint
	}
	_, host, _ := strings.Cut(address, "@")
	return uriHostWithin(host, constraint)
}

// IsValidAllowedSubjectAltName: a bare entry is a DNS name; a prefixed one must name a type
// the allow list understands.
func IsValidAllowedSubjectAltName(entry string) bool {
	entry = strings.TrimSpace(entry)
	if entry == "" {
		return false
	}
	prefix, _, hasPrefix := strings.Cut(entry, ":")
	return !hasPrefix || sanTypeOfPrefix(prefix) != ""
}

func sanTypeOfPrefix(prefix string) string {
	switch strings.ToLower(strings.TrimSpace(prefix)) {
	case "dns":
		return "dns"
	case "ip":
		return "ip"
	case "email":
		return "email"
	case "uri", "url":
		return "uri"
	}
	return ""
}

// canonicalSAN compares DNS names and email domains without case.
func canonicalSAN(kind, value string) string {
	value = strings.TrimSpace(norm.NFC.String(value))
	switch kind {
	case "dns":
		value = strings.ToLower(value)
	case "email":
		if at := strings.LastIndex(value, "@"); at != -1 {
			value = value[:at] + "@" + strings.ToLower(value[at+1:])
		}
	}
	return kind + ":" + value
}

func isSubjectAltNameAllowed(allowed []string, cert *x509.Certificate) bool {
	presented := make([]string, 0, len(cert.DNSNames)+len(cert.IPAddresses)+len(cert.EmailAddresses)+len(cert.URIs))
	for _, name := range cert.DNSNames {
		presented = append(presented, canonicalSAN("dns", name))
	}
	for _, ip := range cert.IPAddresses {
		presented = append(presented, canonicalSAN("ip", ip.String()))
	}
	for _, address := range cert.EmailAddresses {
		presented = append(presented, canonicalSAN("email", address))
	}
	for _, uri := range cert.URIs {
		presented = append(presented, canonicalSAN("uri", uri.String()))
	}
	for _, entry := range allowed {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		canonical := canonicalSAN("dns", entry)
		if prefix, value, hasPrefix := strings.Cut(entry, ":"); hasPrefix && sanTypeOfPrefix(prefix) != "" {
			canonical = canonicalSAN(sanTypeOfPrefix(prefix), value)
		}
		if slices.Contains(presented, canonical) {
			return true
		}
	}
	return false
}

// SerializeAllowedSubjectAltNames is the column's form: a JSON array, or nil for no restriction.
func SerializeAllowedSubjectAltNames(entries []string) *string {
	if len(entries) == 0 {
		return nil
	}
	encoded, _ := json.Marshal(entries) //nolint:errcheck // a slice of strings always marshals
	text := string(encoded)
	return &text
}

// ParseAllowedSubjectAltNames reads the column; text that is not a JSON array restricts nothing.
func ParseAllowedSubjectAltNames(stored *string) []string {
	if stored == nil || *stored == "" {
		return nil
	}
	var parsed []any
	if json.Unmarshal([]byte(*stored), &parsed) != nil {
		return nil
	}
	entries := make([]string, 0, len(parsed))
	for _, entry := range parsed {
		if text, ok := entry.(string); ok {
			entries = append(entries, text)
		}
	}
	return entries
}
