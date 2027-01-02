package service

import (
	"bytes"
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/x509util"
)

const maxCrossSignedChainCertificates = 10

// CrossSigned is a CA's cross-signed certificate as the API shows it.
type CrossSigned struct {
	CaID             uuid.UUID
	Certificate      string
	CertificateChain string
	Issuer           string
	SerialNumber     string
	NotBefore        time.Time
	NotAfter         time.Time
}

type ImportedCrossSigned struct {
	CA                   *models.CA
	CrossSigned          CrossSigned
	ReplacedSerialNumber *string
}

type ImportCrossSignedInput struct {
	Certificate      string
	CertificateChain string
}

func crossSignedMetadata(c *models.CrossSignedCert) CrossSigned {
	return CrossSigned{CaID: c.CaID, Issuer: c.Issuer, SerialNumber: c.SerialNumber, NotBefore: c.NotBefore, NotAfter: c.NotAfter}
}

// loadCrossSigningCA applies the cross-signed certificate routes' checks: any CA that is not an
// internal CA of the actor's org is not found, then the per-CA access check.
func (s *Service) loadCrossSigningCA(ctx context.Context, actor *auth.Identity, id uuid.UUID, action ResourceAction) (*models.CA, error) {
	from := pgtx.Primary
	if action == ActionRead {
		from = pgtx.Replica
	}
	ca, err := s.deps.Store.FindByID(ctx, from, id)
	if err != nil {
		return nil, err
	}
	if ca == nil || !ca.IsInternal() {
		return nil, caNotFound(id)
	}
	if err := s.assertInActorOrg(ctx, actor, ca); err != nil {
		return nil, err
	}
	if err := s.deps.Access.AssertCA(ctx, actor, ca.ProjectID(), ca.ID(), ca.Name(), action); err != nil {
		return nil, err
	}
	return ca, nil
}

// ImportCrossSigned stores, or replaces, the certificate another CA signed for this CA's subject and key.
func (s *Service) ImportCrossSigned(ctx context.Context, actor *auth.Identity, id uuid.UUID, in ImportCrossSignedInput) (*ImportedCrossSigned, error) {
	ca, err := s.loadCrossSigningCA(ctx, actor, id, ActionEdit)
	if err != nil {
		return nil, err
	}
	plan, _, err := s.plan(ctx, ca.ProjectID())
	if err != nil {
		return nil, err
	}
	if !plan.Has(licensemodels.FeaturePkiCrossSignedCa) {
		return nil, errutil.BadRequest("Failed to import a cross-signed certificate due to plan restriction. Upgrade plan to use cross-signed CA certificates.")
	}
	if ca.Status() != models.StatusActive || ca.Internal().ActiveCaCertID == nil {
		return nil, errutil.BadRequest("CA '%s' is not active. Install its certificate and enable it before importing a cross-signed certificate.", ca.Name())
	}
	current, err := s.activeCertChain(ctx, ca)
	if err != nil {
		return nil, err
	}
	subCaDepth, err := s.deps.Store.FindMaxSubCaDepth(ctx, pgtx.Replica, ca.ID())
	if err != nil {
		return nil, err
	}
	validated, err := validateCrossSignedCertificate(current, subCaDepth, in, s.deps.Now())
	if err != nil {
		return nil, err
	}
	encCert, err := s.deps.Keys.Encrypt(ctx, ca.ProjectID(), validated.Cert.Raw)
	if err != nil {
		return nil, err
	}
	encChain, err := s.deps.Keys.Encrypt(ctx, ca.ProjectID(), []byte(validated.ChainPEM))
	if err != nil {
		return nil, err
	}
	issuer, err := x509util.NameFromDER(validated.Cert.RawIssuer)
	if err != nil {
		return nil, errutil.BadRequest("Failed to parse certificate")
	}

	var replaced, saved *models.CrossSignedCert
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.CAs.LockCA(ctx, ca.ID()); err != nil {
			return err
		}
		if replaced, err = st.CAs.FindCrossSigned(ctx, ca.ID()); err != nil {
			return err
		}
		if validated.MaxPathLength != nil {
			depth, err := st.CAs.FindMaxSubCaDepth(ctx, pgtx.Primary, ca.ID())
			if err != nil {
				return err
			}
			if depth > *validated.MaxPathLength {
				return errFewerLevelsThanSubCas()
			}
		}
		saved, err = st.CAs.SaveCrossSigned(ctx, &models.CrossSignedCert{
			CaID: ca.ID(), EncryptedCertificate: encCert, EncryptedCertificateChain: encChain,
			Issuer: issuer.String(), SerialNumber: x509util.SerialToHex(validated.Cert.SerialNumber),
			PublicKeyFingerprint: x509util.PublicKeyFingerprint(validated.Cert),
			NotBefore:            validated.Cert.NotBefore, NotAfter: validated.Cert.NotAfter, MaxPathLength: validated.MaxPathLength,
		})
		return err
	})
	if err != nil {
		return nil, err
	}
	out := &ImportedCrossSigned{CA: ca, CrossSigned: crossSignedMetadata(saved)}
	out.CrossSigned.Certificate = x509util.CertificatePEM(validated.Cert.Raw)
	out.CrossSigned.CertificateChain = validated.ChainPEM
	if replaced != nil {
		out.ReplacedSerialNumber = &replaced.SerialNumber
	}
	return out, nil
}

// GetCrossSigned returns the CA's cross-signed certificate, nil when it has none.
func (s *Service) GetCrossSigned(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.CA, *CrossSigned, error) {
	ca, err := s.loadCrossSigningCA(ctx, actor, id, ActionRead)
	if err != nil {
		return nil, nil, err
	}
	row, err := s.deps.Store.FindCrossSigned(ctx, ca.ID())
	if err != nil || row == nil {
		return ca, nil, err
	}
	der, err := s.deps.Keys.Decrypt(ctx, ca.ProjectID(), row.EncryptedCertificate)
	if err != nil {
		return nil, nil, err
	}
	chain, err := s.deps.Keys.Decrypt(ctx, ca.ProjectID(), row.EncryptedCertificateChain)
	if err != nil {
		return nil, nil, err
	}
	out := crossSignedMetadata(row)
	out.Certificate = x509util.CertificatePEM(der)
	out.CertificateChain = string(chain)
	return ca, &out, nil
}

// DeleteCrossSigned removes the CA's cross-signed certificate and returns what it removed.
func (s *Service) DeleteCrossSigned(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.CA, *CrossSigned, error) {
	ca, err := s.loadCrossSigningCA(ctx, actor, id, ActionEdit)
	if err != nil {
		return nil, nil, err
	}
	var deleted *models.CrossSignedCert
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		deleted, err = st.CAs.DeleteCrossSigned(ctx, ca.ID())
		return err
	})
	if err != nil {
		return nil, nil, err
	}
	if deleted == nil {
		return nil, nil, errutil.NotFound("CA '%s' has no cross-signed certificate", ca.Name())
	}
	out := crossSignedMetadata(deleted)
	return ca, &out, nil
}

// assertCrossSignedAllowSubCa refuses to put a CA (with attachedDepth levels of its own sub-CAs)
// under parentID when a cross-signed certificate in parentID's hierarchy limits the levels below it.
func assertCrossSignedAllowSubCa(ctx context.Context, st Stores, parentID uuid.UUID, attachedID *uuid.UUID, now time.Time) error {
	certs, err := st.CAs.LockHierarchyAndFindUnexpiredCrossSigned(ctx, parentID, now)
	if err != nil {
		return err
	}
	var limited []models.CrossSignedInHierarchy
	for _, c := range certs {
		if c.Cert.MaxPathLength != nil {
			limited = append(limited, c)
		}
	}
	if len(limited) == 0 {
		return nil
	}
	attachedDepth := 0
	if attachedID != nil {
		if attachedDepth, err = st.CAs.FindMaxSubCaDepth(ctx, pgtx.Primary, *attachedID); err != nil {
			return err
		}
	}
	for _, c := range limited {
		if c.Depth+1+attachedDepth > *c.Cert.MaxPathLength {
			return errutil.BadRequest("The cross-signed certificate of CA '%s' doesn't allow another CA level below it, so this CA can't be added under it. Replace that cross-signed certificate with one that allows more levels, or remove it first.", c.CaName)
		}
	}
	return nil
}

// IssuedChain is the chain placed after a certificate the CA issues: the CA certificate and its chain,
// with the first of them that has a valid cross-signed copy replaced by that copy and its old chain.
func (s *Service) issuedChain(ctx context.Context, ca *models.CA, c *CertChain) (string, error) {
	defaultChain := strings.TrimSpace(c.Certificate + "\n" + c.CertificateChain)
	chainCerts, _ := x509util.ParsePEMCertificateChain(defaultChain)
	fingerprints := make([]string, len(chainCerts))
	for i, cert := range chainCerts {
		fingerprints[i] = x509util.PublicKeyFingerprint(cert)
	}
	crossSigned, err := s.deps.Store.FindValidCrossSignedInHierarchy(ctx, ca.ID(), fingerprints, s.deps.Now())
	if err != nil || len(crossSigned) == 0 {
		return defaultChain, err
	}
	copies := make([]*x509.Certificate, len(crossSigned))
	for i, row := range crossSigned {
		der, err := s.deps.Keys.Decrypt(ctx, ca.ProjectID(), row.EncryptedCertificate)
		if err != nil {
			return "", err
		}
		if copies[i], err = x509.ParseCertificate(der); err != nil {
			return "", fmt.Errorf("certauthority: parsing cross-signed certificate of CA %s: %w", row.CaID, err)
		}
	}
	for index, chainCert := range chainCerts {
		for i, copyCert := range copies {
			if !x509util.IsSameCertificateIdentity(copyCert, chainCert) {
				continue
			}
			oldChain, err := s.deps.Keys.Decrypt(ctx, ca.ProjectID(), crossSigned[i].EncryptedCertificateChain)
			if err != nil {
				return "", err
			}
			parts := make([]string, 0, index+2)
			for _, below := range chainCerts[:index] {
				parts = append(parts, x509util.CertificatePEM(below.Raw))
			}
			parts = append(parts, x509util.CertificatePEM(copyCert.Raw), string(oldChain))
			var kept []string
			for _, p := range parts {
				if p = strings.TrimSpace(p); p != "" {
					kept = append(kept, p)
				}
			}
			return strings.Join(kept, "\n"), nil
		}
	}
	return defaultChain, nil
}

// IssuedCertChain returns an internal CA certificate, its own chain, and the chain a certificate
// issued under it carries (with any valid cross-signed copy substituted).
func (s *Service) IssuedCertChain(ctx context.Context, caCertID uuid.UUID) (*IssuedCertChain, error) {
	row, err := s.deps.Store.FindCert(ctx, pgtx.Replica, caCertID)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, errutil.NotFound("CA certificate with ID '%s' not found", caCertID)
	}
	ca, err := s.deps.Store.FindByID(ctx, pgtx.Replica, row.CaID)
	if err != nil {
		return nil, err
	}
	if ca == nil {
		return nil, caNotFound(row.CaID)
	}
	c, err := s.decryptCertChain(ctx, ca.ProjectID(), row)
	if err != nil {
		return nil, err
	}
	issued, err := s.issuedChain(ctx, ca, c)
	if err != nil {
		return nil, err
	}
	return &IssuedCertChain{CaCertificate: c.Certificate, CaCertificateChain: c.CertificateChain, IssuedChain: issued}, nil
}

type IssuedCertChain struct {
	CaCertificate      string
	CaCertificateChain string
	IssuedChain        string
}

func errFewerLevelsThanSubCas() error {
	return errutil.BadRequest("This certificate allows fewer CA levels below it than the CAs under this CA need. Have the old CA keep the path length from the CSR.")
}

type validatedCrossSigned struct {
	Cert          *x509.Certificate
	ChainPEM      string
	MaxPathLength *int
}

func formatCertificateDate(t time.Time) string { return t.UTC().Format("Jan 2, 2006") }

func certificateLabel(c *x509.Certificate) string {
	if name, err := x509util.NameFromDER(c.RawSubject); err == nil {
		if cn := name.Parts().CommonName; cn != "" {
			return cn
		}
		return name.String()
	}
	return c.Subject.String()
}

func isSignedBy(c, signer *x509.Certificate) bool {
	return signer.CheckSignature(c.SignatureAlgorithm, c.RawTBSCertificate, c.Signature) == nil
}

func canSignCertificates(c *x509.Certificate) bool {
	return c.KeyUsage == 0 || c.KeyUsage&x509.KeyUsageCertSign != 0
}

func isSelfIssued(c *x509.Certificate) bool { return bytes.Equal(c.RawSubject, c.RawIssuer) }

func pathLength(c *x509.Certificate) *int {
	if !c.BasicConstraintsValid || (c.MaxPathLen <= 0 && !c.MaxPathLenZero) {
		return nil
	}
	pl := c.MaxPathLen
	return &pl
}

// caLevelsAllowedBelowCopy is, for the copy and each chain certificate, how many CA levels its path
// length leaves for CAs below the copy; nil where a certificate sets no limit.
func caLevelsAllowedBelowCopy(copyCert *x509.Certificate, chain []*x509.Certificate) []*int {
	path := append([]*x509.Certificate{copyCert}, chain...)
	out := make([]*int, len(path))
	for i, c := range path {
		pl := pathLength(c)
		if pl == nil {
			continue
		}
		counted := 0
		for _, below := range path[:i] {
			if !isSelfIssued(below) {
				counted++
			}
		}
		levels := *pl - counted
		out[i] = &levels
	}
	return out
}

func parseCrossSignedPEMs(text string) ([]*x509.Certificate, bool, error) {
	blocks := x509util.SplitPEMChain(text)
	if len(blocks) != strings.Count(text, "-----BEGIN ") {
		return nil, false, nil
	}
	certs := make([]*x509.Certificate, 0, len(blocks))
	for _, b := range blocks {
		c, err := x509util.ParseCertificatePEMChecked(b)
		var mismatch *x509util.SignatureAlgorithmMismatchError
		if errors.As(err, &mismatch) {
			return nil, false, errutil.BadRequest("%s", mismatch.Error())
		}
		if err != nil {
			return nil, false, nil
		}
		certs = append(certs, c)
	}
	return certs, true, nil
}

// validateCrossSignedCertificate applies validateCrossSignedCertificate's checks, in the TS order.
func validateCrossSignedCertificate(current *CertChain, subCaDepth int, in ImportCrossSignedInput, now time.Time) (*validatedCrossSigned, error) {
	parsed, ok, err := parseCrossSignedPEMs(in.Certificate)
	if err != nil {
		return nil, err
	}
	if !ok || len(parsed) != 1 {
		return nil, errutil.BadRequest("Paste a single PEM-encoded certificate, including its BEGIN and END lines.")
	}
	copyCert := parsed[0]
	chain, ok, err := parseCrossSignedPEMs(in.CertificateChain)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errutil.BadRequest("The certificate chain contains a block that is not a valid certificate. Paste each certificate in full, including its BEGIN and END lines.")
	}
	caCert := current.Parsed
	if !x509util.IsSameCertificateIdentity(copyCert, caCert) {
		if x509util.HasSamePublicKey(copyCert, caCert) {
			return nil, errutil.BadRequest("This certificate's subject doesn't match this CA. Have the old CA sign the CSR from this CA.")
		}
		return nil, errutil.BadRequest("This certificate's key doesn't match this CA. Have the old CA sign the CSR from this CA.")
	}
	if len(copyCert.SubjectKeyId) > 0 {
		caKeyID, err := subjectKeyID(caCert.PublicKey)
		if err != nil {
			return nil, err
		}
		if !bytes.Equal(copyCert.SubjectKeyId, caKeyID) {
			return nil, errutil.BadRequest("This certificate's key identifier doesn't match this CA. Have the old CA keep the key identifier from the CSR.")
		}
	}
	if isSignedBy(copyCert, copyCert) {
		return nil, errutil.BadRequest("This certificate is self-signed. Have the old CA sign the CSR from this CA.")
	}
	isCaOwnCertificate := bytes.Equal(copyCert.Raw, caCert.Raw)
	if caParents, _ := x509util.ParsePEMCertificateChain(current.CertificateChain); !isCaOwnCertificate && len(caParents) > 0 {
		isCaOwnCertificate = isSignedBy(copyCert, caParents[0])
	}
	if isCaOwnCertificate {
		return nil, errutil.BadRequest("This is the CA's own certificate. Import the cross-signed certificate your old CA signed.")
	}
	if !copyCert.BasicConstraintsValid || !copyCert.IsCA {
		return nil, errutil.BadRequest("This isn't a CA certificate. Have the old CA sign the CSR as a CA certificate.")
	}
	caLevelsBelowCopy := subCaDepth
	if pl := pathLength(caCert); pl != nil {
		caLevelsBelowCopy = *pl
	}
	if pl := pathLength(copyCert); pl != nil && *pl < caLevelsBelowCopy {
		return nil, errFewerLevelsThanSubCas()
	}
	if !canSignCertificates(copyCert) {
		return nil, errutil.BadRequest("This certificate can't sign certificates. Have the old CA include the Certificate Sign key usage.")
	}
	if !copyCert.NotAfter.After(now) {
		return nil, errutil.BadRequest("This certificate expired on %s. Have the old CA sign a new one.", formatCertificateDate(copyCert.NotAfter))
	}
	if len(chain) == 0 {
		return nil, errutil.BadRequest("Paste the old CA's certificates in the certificate chain, starting with the CA that signed this certificate and ending with its root.")
	}
	if len(chain) > maxCrossSignedChainCertificates {
		return nil, errutil.BadRequest("The chain has %d certificates. Paste only the old CA's certificates, from the one that signed this certificate up to its root (at most %d).", len(chain), maxCrossSignedChainCertificates)
	}
	issuerCert := chain[0]
	if !bytes.Equal(issuerCert.RawSubject, copyCert.RawIssuer) || !isSignedBy(copyCert, issuerCert) {
		return nil, errutil.BadRequest("The first certificate in the chain didn't sign this certificate. Start the chain with the old CA that signed it.")
	}
	selfSigned := make([]bool, len(chain))
	for i, c := range chain {
		selfSigned[i] = isSelfIssued(c) && isSignedBy(c, c)
	}
	levelsAllowed := caLevelsAllowedBelowCopy(copyCert, chain)
	for i, c := range chain {
		label := fmt.Sprintf("Certificate %d in the chain (%s)", i+1, certificateLabel(c))
		switch {
		case i < len(chain)-1 && selfSigned[i]:
			return nil, errutil.BadRequest("%s is a root certificate. Put the old root once, at the end of the chain.", label)
		case !c.BasicConstraintsValid || !c.IsCA:
			return nil, errutil.BadRequest("%s isn't a CA certificate. Paste only the old CA's certificates up to its root.", label)
		case !canSignCertificates(c):
			return nil, errutil.BadRequest("%s can't sign certificates. Have an old CA that can sign certificates sign the CSR.", label)
		case c.NotBefore.After(now):
			return nil, errutil.BadRequest("%s isn't valid until %s. Paste its current certificate.", label, formatCertificateDate(c.NotBefore))
		case !c.NotAfter.After(now):
			return nil, errutil.BadRequest("%s expired on %s. Paste its current certificate.", label, formatCertificateDate(c.NotAfter))
		case c.NotAfter.Before(copyCert.NotAfter):
			return nil, errutil.BadRequest("%s expires on %s, before this cross-signed certificate. Have the old CA sign a cross-signed certificate that expires by then.", label, formatCertificateDate(c.NotAfter))
		case levelsAllowed[i+1] != nil && *levelsAllowed[i+1] < caLevelsBelowCopy:
			return nil, errutil.BadRequest("%s allows fewer CA levels below it than this CA needs. Have an old CA without that path length limit sign the CSR.", label)
		}
	}
	for i := 1; i < len(chain); i++ {
		if !bytes.Equal(chain[i-1].RawIssuer, chain[i].RawSubject) || !isSignedBy(chain[i-1], chain[i]) {
			return nil, errutil.BadRequest("Certificate %d in the chain didn't sign certificate %d. Paste the old CA's certificates in order, up to its root.", i+1, i)
		}
	}
	if !selfSigned[len(chain)-1] {
		return nil, errutil.BadRequest("The chain doesn't end with a root certificate. Add the old CA's root certificate at the end.")
	}
	var maxPathLength *int
	for _, levels := range levelsAllowed {
		if levels != nil && (maxPathLength == nil || *levels < *maxPathLength) {
			maxPathLength = levels
		}
	}
	chainPEMs := make([]string, len(chain))
	for i, c := range chain {
		chainPEMs[i] = x509util.CertificatePEM(c.Raw)
	}
	return &validatedCrossSigned{Cert: copyCert, ChainPEM: strings.TrimSpace(strings.Join(chainPEMs, "\n")), MaxPathLength: maxPathLength}, nil
}
