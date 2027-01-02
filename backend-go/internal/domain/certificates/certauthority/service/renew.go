package service

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/x509"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/x509util"
)

type Renewed struct {
	CA               *models.CA
	CertID           uuid.UUID
	Certificate      string
	CertificateChain string
	SerialNumber     string
}

// currentPathLength is the active certificate's path length, copied onto the renewal so sub-CAs
// already issued under it stay valid.
func currentPathLength(cert *x509.Certificate) *int {
	if !cert.BasicConstraintsValid || (cert.MaxPathLen <= 0 && !cert.MaxPathLenZero) {
		return nil
	}
	pl := cert.MaxPathLen
	return &pl
}

// Renew issues a new certificate for the CA's existing key: a root signs its own, an intermediate is
// signed again by its parent in Infisical.
func (s *Service) Renew(ctx context.Context, actor *auth.Identity, id uuid.UUID, notAfter time.Time) (*Renewed, error) {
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
	if !ca.IsInternal() {
		return nil, caTypeMismatch(id, ca.Type())
	}
	internal := ca.Internal()
	if internal.ActiveCaCertID == nil {
		return nil, errutil.BadRequest("CA does not have a certificate installed")
	}
	if err := s.deps.Access.AssertCA(ctx, actor, ca.ProjectID(), ca.ID(), ca.Name(), ActionEdit); err != nil {
		return nil, err
	}
	if ca.Status() == models.StatusDisabled {
		return nil, errutil.BadRequest("CA is disabled")
	}
	if x509util.KeyAlgorithm(internal.KeyAlgorithm).IsPQC() {
		return nil, errutil.NotImplemented("Post-quantum CA key algorithms are not available in this server yet")
	}
	current, err := s.activeCertChain(ctx, ca)
	if err != nil {
		return nil, err
	}
	serial, err := x509util.NewSerialNumber()
	if err != nil {
		return nil, err
	}
	signer, secret, err := s.caSigner(ctx, pgtx.Replica, ca)
	if err != nil {
		return nil, err
	}
	dn, err := x509util.ParseName(internal.DN)
	if err != nil {
		return nil, err
	}
	dnDER, err := dn.DER()
	if err != nil {
		return nil, err
	}
	notBefore := s.deps.Now()
	pathLength := currentPathLength(current.Parsed)

	var der []byte
	chain := ""
	switch internal.Type {
	case models.InternalRoot:
		if !notAfter.After(current.Parsed.NotAfter) {
			return nil, errutil.BadRequest("New Root CA certificate must have notAfter date that is greater than the current certificate notAfter date")
		}
		if _, der, err = selfSignedCACertificate(caCertificateInput{
			Signer: signer, KeyAlgorithm: x509util.KeyAlgorithm(internal.KeyAlgorithm), SubjectDER: dnDER,
			NotBefore: notBefore, NotAfter: notAfter, MaxPathLength: pathLength, SerialNumber: serial,
		}); err != nil {
			return nil, err
		}
	case models.InternalIntermediate:
		if der, chain, err = s.renewUnderParent(ctx, ca, current.Parsed, signer.Public(), dnDER, serial, notBefore, notAfter, pathLength); err != nil {
			return nil, err
		}
	default:
		return nil, errutil.BadRequest("Unrecognized CA type")
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	sealed, err := s.sealCACert(ctx, ca.ProjectID(), der, []byte(chain))
	if err != nil {
		return nil, err
	}
	var certID uuid.UUID
	var saved *models.CA
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		row, err := st.CAs.CreateCert(ctx, &models.Cert{
			CaID: ca.ID(), EncryptedCertificate: sealed.EncryptedCertificate, EncryptedCertificateChain: sealed.EncryptedChain,
			Version: current.Version + 1, CaSecretID: secret.ID,
		})
		if err != nil {
			return err
		}
		certID = row.ID
		if err := ca.InstallCertificate(models.InstalledCertificate{
			CertID: row.ID, SerialNumber: x509util.SerialToHex(cert.SerialNumber), NotBefore: notBefore, NotAfter: notAfter,
		}); err != nil {
			return err
		}
		saved, err = st.CAs.Save(ctx, ca)
		return err
	})
	if err != nil {
		return nil, err
	}
	s.rebuildCrlAfterChange(ctx, saved, models.CrlTriggerCaRenewal)
	return &Renewed{
		CA: saved, CertID: certID, Certificate: x509util.CertificatePEM(der), CertificateChain: chain,
		SerialNumber: x509util.SerialToHex(cert.SerialNumber),
	}, nil
}

func (s *Service) renewUnderParent(ctx context.Context, ca *models.CA, current *x509.Certificate, pub crypto.PublicKey, dnDER []byte, serial string, notBefore, notAfter time.Time, pathLength *int) ([]byte, string, error) {
	internal := ca.Internal()
	if internal.ParentCaID == nil {
		return nil, "", errutil.BadRequest("Failed to renew intermediate CA certificate with external parent CA")
	}
	parent, err := s.deps.Store.FindByID(ctx, pgtx.Replica, *internal.ParentCaID)
	if err != nil {
		return nil, "", err
	}
	if parent == nil {
		return nil, "", caNotFound(*internal.ParentCaID)
	}
	if !parent.IsInternal() {
		return nil, "", errutil.BadRequest("Parent CA not found")
	}
	if parent.Internal().ActiveCaCertID == nil {
		return nil, "", errutil.BadRequest("Parent CA does not have a certificate installed")
	}
	parentCert, err := s.activeCertChain(ctx, parent)
	if err != nil {
		return nil, "", err
	}
	if !notAfter.After(current.NotAfter) {
		return nil, "", errutil.BadRequest("New Intermediate CA certificate must have notAfter date that is greater than the current certificate notAfter date")
	}
	if notAfter.After(parentCert.Parsed.NotAfter) {
		return nil, "", errutil.BadRequest("New Intermediate CA certificate must have notAfter date that is equal to or smaller than the notAfter date of the parent CA certificate current certificate notAfter date")
	}
	parentSigner, _, err := s.caSigner(ctx, pgtx.Replica, parent)
	if err != nil {
		return nil, "", err
	}
	serialInt, _ := x509util.SerialToBigInt(serial)
	ski, err := subjectKeyID(pub)
	if err != nil {
		return nil, "", err
	}
	pathLen, pathLenZero := maxPathLen(pathLength)
	tmpl := &x509.Certificate{
		SerialNumber: serialInt, RawSubject: dnDER, NotBefore: notBefore, NotAfter: notAfter,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign | x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true, IsCA: true, MaxPathLen: pathLen, MaxPathLenZero: pathLenZero,
		SubjectKeyId:       ski,
		SignatureAlgorithm: x509util.SignatureAlgorithm(x509util.KeyAlgorithm(parent.Internal().KeyAlgorithm)),
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, parentCert.Parsed, pub, parentSigner)
	if err != nil {
		return nil, "", fmt.Errorf("certauthority: renewing intermediate certificate: %w", err)
	}
	return der, strings.TrimSpace(parentCert.Certificate + "\n" + parentCert.CertificateChain), nil
}
