package service

import (
	"context"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/x509util"
)

func caCertNotInstalled(caName string) error {
	return errutil.BadRequest("Certificate authority '%s' has no CA certificate installed. Generate its CA certificate (a root CA) or install a signed one (an intermediate CA) before issuing.", caName)
}

func caExpired(caName string, notAfter time.Time) error {
	return errutil.BadRequest("Certificate authority '%s' expired on %s. Renew the CA before issuing.", caName, isoTime(notAfter))
}

func parseCSR(text string) (*x509.CertificateRequest, error) {
	block, _ := pem.Decode([]byte(strings.TrimSpace(text)))
	if block != nil {
		if csr, err := x509.ParseCertificateRequest(block.Bytes); err == nil {
			return csr, nil
		}
	}
	return nil, errutil.BadRequest("The certificate signing request could not be parsed. Supply a PEM-encoded PKCS#10 request.")
}

// normalizedURL is the form two CRL distribution point URLs are compared in: scheme and host lower
// case, trailing slashes dropped from the path.
func normalizedURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return trimmed
	}
	out := strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host) + strings.TrimRight(u.EscapedPath(), "/")
	if u.RawQuery != "" {
		out += "?" + u.RawQuery
	}
	if u.Fragment != "" {
		out += "#" + u.EscapedFragment()
	}
	return out
}

// crlDistributionPoints is the managed CRL URL (unless disabled) followed by the CA's own URLs,
// without duplicates.
func crlDistributionPoints(managedURL string, custom []string, disableManaged bool) []string {
	sources := custom
	if !disableManaged {
		sources = append([]string{managedURL}, custom...)
	}
	seen := map[string]bool{}
	out := []string{}
	for _, raw := range sources {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || seen[normalizedURL(trimmed)] {
			continue
		}
		seen[normalizedURL(trimmed)] = true
		out = append(out, trimmed)
	}
	return out
}

// issuingCA is a CA ready to sign an intermediate: its active certificate and the validity asked for.
type issuingCA struct {
	CA        *models.CA
	Cert      *CertChain
	NotBefore time.Time
	NotAfter  time.Time
}

// assertCanSignIntermediate applies the TS checks, in order, for a CA about to sign a sub-CA.
func (s *Service) assertCanSignIntermediate(ctx context.Context, from pgtx.ReadFrom, ca *models.CA, notBefore *time.Time, notAfter time.Time, maxPathLength int) (*issuingCA, error) {
	if !ca.IsInternal() {
		return nil, caTypeMismatch(ca.ID(), ca.Type())
	}
	if ca.Status() == models.StatusDisabled {
		return nil, errutil.BadRequest("Certificate authority '%s' is disabled. Enable it before signing an intermediate certificate.", ca.Name())
	}
	internal := ca.Internal()
	if internal.ActiveCaCertID == nil {
		return nil, caCertNotInstalled(ca.Name())
	}
	if x509util.KeyAlgorithm(internal.KeyAlgorithm).IsPQC() {
		return nil, errutil.NotImplemented("Post-quantum CA key algorithms are not available in this server yet")
	}
	row, err := s.deps.Store.FindCert(ctx, from, *internal.ActiveCaCertID)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, errutil.NotFound("CA certificate not found")
	}
	now := s.deps.Now()
	if internal.NotAfter != nil && now.After(*internal.NotAfter) {
		return nil, caExpired(ca.Name(), *internal.NotAfter)
	}
	cert, err := s.decryptCertChain(ctx, ca.ProjectID(), row)
	if err != nil {
		return nil, err
	}
	if c := cert.Parsed; c.BasicConstraintsValid && (c.MaxPathLen > 0 || c.MaxPathLenZero) {
		caPathLength := c.MaxPathLen
		if caPathLength == 0 {
			return nil, errutil.BadRequest("Certificate authority '%s' has a path length of 0, so it cannot sign intermediate certificates. Sign with a CA that allows a longer path.", ca.Name())
		}
		if maxPathLength >= caPathLength || maxPathLength == -1 {
			return nil, errutil.BadRequest("The requested maxPathLength (%d) must be less than the path length of certificate authority '%s' (%d).", maxPathLength, ca.Name(), caPathLength)
		}
	}
	nb := now
	if notBefore != nil {
		nb = *notBefore
	}
	if nb.Before(cert.Parsed.NotBefore) {
		return nil, errutil.BadRequest("notBefore (%s) is before the CA certificate's notBefore (%s). Choose a notBefore on or after it.", isoTime(nb), isoTime(cert.Parsed.NotBefore))
	}
	if !notAfter.After(now) {
		return nil, errutil.BadRequest("CA notAfter date (%s) must be in the future", isoTime(notAfter))
	}
	if notBefore != nil && !notAfter.After(*notBefore) {
		return nil, errutil.BadRequest("CA notAfter date (%s) must be after its notBefore date (%s)", isoTime(notAfter), isoTime(*notBefore))
	}
	if notAfter.After(cert.Parsed.NotAfter) {
		return nil, errutil.BadRequest("notAfter (%s) is after the CA certificate's notAfter (%s). Choose a notAfter on or before it.", isoTime(notAfter), isoTime(cert.Parsed.NotAfter))
	}
	return &issuingCA{CA: ca, Cert: cert, NotBefore: nb, NotAfter: notAfter}, nil
}

// SignIntermediateInput asks a CA to sign a sub-CA's CSR. MaxPathLength -1 means no limit.
type SignIntermediateInput struct {
	CSR           string
	NotBefore     *time.Time
	NotAfter      time.Time
	MaxPathLength int
}

type SignedIntermediate struct {
	CA                   *models.CA
	Certificate          string
	IssuingCaCertificate string
	CertificateChain     string
	SerialNumber         string
	Parsed               *x509.Certificate
}

// SignIntermediate is POST /pki/ca/{caId}/sign-intermediate: the CA signs a CSR for a CA outside
// Infisical (or in another project).
func (s *Service) SignIntermediate(ctx context.Context, actor *auth.Identity, id uuid.UUID, in SignIntermediateInput) (*SignedIntermediate, error) {
	ca, err := s.deps.Store.FindByID(ctx, pgtx.Replica, id)
	if err != nil {
		return nil, err
	}
	if ca == nil {
		return nil, caNotFound(id)
	}
	if err := s.assertInActorOrg(ctx, actor, ca); err != nil {
		return nil, err
	}
	if err := s.deps.Access.AssertCA(ctx, actor, ca.ProjectID(), ca.ID(), ca.Name(), ActionEdit); err != nil {
		return nil, err
	}
	return s.signIntermediate(ctx, pgtx.Replica, ca, in)
}

func (s *Service) signIntermediate(ctx context.Context, from pgtx.ReadFrom, ca *models.CA, in SignIntermediateInput) (*SignedIntermediate, error) {
	issuer, err := s.assertCanSignIntermediate(ctx, from, ca, in.NotBefore, in.NotAfter, in.MaxPathLength)
	if err != nil {
		return nil, err
	}
	csr, err := parseCSR(in.CSR)
	if err != nil {
		return nil, err
	}
	if _, ok := x509util.KeyAlgorithmOf(csr.PublicKey); !ok {
		return nil, errutil.BadRequest("The certificate signing request uses a key algorithm certificate authority '%s' cannot issue.", ca.Name())
	}
	signer, _, err := s.caSigner(ctx, from, ca)
	if err != nil {
		return nil, err
	}
	crl, err := s.deps.Store.FindCrl(ctx, from, ca.ID())
	if err != nil {
		return nil, err
	}
	if crl == nil {
		return nil, errutil.NotFound("CRL for CA with ID '%s' not found", ca.ID())
	}
	serial, err := x509util.NewSerialNumber()
	if err != nil {
		return nil, err
	}
	serialInt, _ := x509util.SerialToBigInt(serial)
	ski, err := subjectKeyID(csr.PublicKey)
	if err != nil {
		return nil, err
	}
	internal := ca.Internal()
	pathLen, pathLenZero := maxPathLen(&in.MaxPathLength)
	tmpl := &x509.Certificate{
		SerialNumber: serialInt, RawSubject: csr.RawSubject, NotBefore: issuer.NotBefore, NotAfter: issuer.NotAfter,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign | x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true, IsCA: true, MaxPathLen: pathLen, MaxPathLenZero: pathLenZero,
		SubjectKeyId:          ski,
		CRLDistributionPoints: crlDistributionPoints(s.managedCrlURL(crl.ID), internal.CrlDistributionPointUrls, internal.DisableManagedCrlDistributionPointUrl),
		IssuingCertificateURL: []string{s.caIssuerURL(ca.ID(), issuer.Cert.CertID)},
		SignatureAlgorithm:    x509util.SignatureAlgorithm(x509util.KeyAlgorithm(internal.KeyAlgorithm)),
	}
	parent := issuer.Cert.Parsed
	if len(parent.SubjectKeyId) == 0 {
		withSKI := *parent
		if withSKI.SubjectKeyId, err = subjectKeyID(signer.Public()); err != nil {
			return nil, err
		}
		parent = &withSKI
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, parent, csr.PublicKey, signer)
	if err != nil {
		return nil, fmt.Errorf("certauthority: signing intermediate certificate: %w", err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	return &SignedIntermediate{
		CA: ca, Certificate: x509util.CertificatePEM(der), IssuingCaCertificate: issuer.Cert.Certificate,
		CertificateChain: strings.TrimSpace(issuer.Cert.Certificate + "\n" + issuer.Cert.CertificateChain),
		SerialNumber:     x509util.SerialToHex(cert.SerialNumber), Parsed: cert,
	}, nil
}

func (s *Service) managedCrlURL(crlID uuid.UUID) string {
	return s.deps.SiteURL + "/api/v1/cert-manager/crl/" + crlID.String() + "/der"
}

func (s *Service) caIssuerURL(caID, certID uuid.UUID) string {
	return s.deps.SiteURL + "/api/v1/cert-manager/ca/internal/" + caID.String() + "/certificates/" + certID.String() + "/der"
}
