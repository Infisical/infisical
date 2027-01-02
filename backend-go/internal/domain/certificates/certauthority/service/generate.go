package service

import (
	"context"
	"crypto/rand"
	"crypto/x509"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/x509util"
)

// GenerateCertInput asks for a new CA certificate. MaxPathLength -1 means no limit.
type GenerateCertInput struct {
	NotBefore     time.Time
	NotAfter      time.Time
	MaxPathLength int
}

type GeneratedCert struct {
	CA               *models.CA
	Certificate      string
	CertificateChain string
	SerialNumber     string
	CertID           uuid.UUID
}

// GenerateRootCert gives a root CA a new self-signed certificate and makes it active.
func (s *Service) GenerateRootCert(ctx context.Context, actor *auth.Identity, id uuid.UUID, in GenerateCertInput) (*GeneratedCert, error) {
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
	if internal.Type != models.InternalRoot {
		return nil, errutil.BadRequest("Certificate generation is only available for root CAs")
	}
	if err := s.deps.Access.AssertCA(ctx, actor, ca.ProjectID(), ca.ID(), ca.Name(), ActionEdit); err != nil {
		return nil, err
	}
	if x509util.KeyAlgorithm(internal.KeyAlgorithm).IsPQC() {
		return nil, errutil.NotImplemented("Post-quantum CA key algorithms are not available in this server yet")
	}
	if err := assertCaValidityDates(in.NotBefore, in.NotAfter, s.deps.Now()); err != nil {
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
	dnDER, err := dnDEROf(internal.DN)
	if err != nil {
		return nil, err
	}
	maxPathLength := in.MaxPathLength
	cert, der, err := selfSignedCACertificate(caCertificateInput{
		Signer: signer, KeyAlgorithm: x509util.KeyAlgorithm(internal.KeyAlgorithm), SubjectDER: dnDER,
		NotBefore: in.NotBefore, NotAfter: in.NotAfter, MaxPathLength: &maxPathLength, SerialNumber: serial,
	})
	if err != nil {
		return nil, err
	}
	sealed, err := s.sealCACert(ctx, ca.ProjectID(), der, nil)
	if err != nil {
		return nil, err
	}
	version := 1
	if internal.ActiveCaCertID != nil {
		current, err := s.deps.Store.FindCert(ctx, pgtx.Replica, *internal.ActiveCaCertID)
		if err != nil {
			return nil, err
		}
		if current != nil {
			version = current.Version + 1
		}
	}
	var certID uuid.UUID
	var saved *models.CA
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		row, err := st.CAs.CreateCert(ctx, &models.Cert{
			CaID: ca.ID(), EncryptedCertificate: sealed.EncryptedCertificate, EncryptedCertificateChain: sealed.EncryptedChain,
			Version: version, CaSecretID: secret.ID,
		})
		if err != nil {
			return err
		}
		certID = row.ID
		if err := ca.InstallCertificate(models.InstalledCertificate{
			CertID: row.ID, SerialNumber: serial, NotBefore: in.NotBefore, NotAfter: in.NotAfter, MaxPathLength: &maxPathLength,
		}); err != nil {
			return err
		}
		saved, err = st.CAs.Save(ctx, ca)
		return err
	})
	if err != nil {
		return nil, err
	}
	s.rebuildCrlAfterChange(ctx, saved, models.CrlTriggerCaCertificateGeneration)
	return &GeneratedCert{CA: saved, Certificate: x509util.CertificatePEM(cert.Raw), SerialNumber: serial, CertID: certID}, nil
}

// GenerateIntermediateCert has an internal parent CA sign a new certificate for an intermediate CA's
// key and installs it (generateIntermediateCaCertificate).
func (s *Service) GenerateIntermediateCert(ctx context.Context, actor *auth.Identity, id, parentID uuid.UUID, in GenerateCertInput) (*GeneratedCert, error) {
	ca, err := s.loadForGeneration(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	parent, err := s.loadForGeneration(ctx, actor, parentID)
	if err != nil {
		return nil, err
	}
	if ca.ProjectID() != parent.ProjectID() {
		return nil, errutil.Forbidden("Intermediate and Parent CA must belong to the same project")
	}
	if err := s.deps.Access.AssertCA(ctx, actor, ca.ProjectID(), ca.ID(), ca.Name(), ActionEdit); err != nil {
		return nil, err
	}
	if err := s.deps.Access.AssertCA(ctx, actor, parent.ProjectID(), parent.ID(), parent.Name(), ActionEdit); err != nil {
		return nil, err
	}
	if x509util.KeyAlgorithm(ca.Internal().KeyAlgorithm).IsPQC() || x509util.KeyAlgorithm(parent.Internal().KeyAlgorithm).IsPQC() {
		return nil, errutil.NotImplemented("Post-quantum CA key algorithms are not available in this server yet")
	}
	signer, _, err := s.caSigner(ctx, pgtx.Primary, ca)
	if err != nil {
		return nil, err
	}
	dnDER, err := dnDEROf(ca.Internal().DN)
	if err != nil {
		return nil, err
	}
	csrDER, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{RawSubject: dnDER}, signer)
	if err != nil {
		return nil, err
	}
	notBefore := in.NotBefore
	signed, err := s.signIntermediate(ctx, pgtx.Primary, parent, SignIntermediateInput{
		CSR: x509util.CSRPEM(csrDER), NotBefore: &notBefore, NotAfter: in.NotAfter, MaxPathLength: in.MaxPathLength,
	})
	if err != nil {
		return nil, err
	}
	internal := ca.Internal()
	if internal.Type == models.InternalRoot {
		return nil, errutil.BadRequest("Root CAs sign their own certificate, so you can't import one. To have another CA sign this CA, import a cross-signed certificate instead.")
	}
	if internal.ParentCaID != nil && *internal.ParentCaID != parentID {
		return nil, errutil.BadRequest("Cannot import certificate to intermediate CA chained to internal parent CA")
	}
	saved, err := s.installSignedCertificate(ctx, ca, signedCertificate{
		Certificate: signed.Certificate, CertificateChain: signed.CertificateChain, ParentCaID: &parentID,
		Trigger: models.CrlTriggerCaCertificateGeneration,
	})
	if err != nil {
		return nil, err
	}
	if s.deps.SigningConfigs != nil {
		if err := s.deps.SigningConfigs.UseInternalParent(ctx, internal.ID, parentID); err != nil {
			return nil, err
		}
	}
	return &GeneratedCert{
		CA: saved, Certificate: signed.Certificate, CertificateChain: signed.CertificateChain,
		SerialNumber: signed.SerialNumber, CertID: *saved.Internal().ActiveCaCertID,
	}, nil
}

func (s *Service) loadForGeneration(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.CA, error) {
	ca, err := s.deps.Store.FindByID(ctx, pgtx.Primary, id)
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
	return ca, nil
}

func dnDEROf(dn string) ([]byte, error) {
	name, err := x509util.ParseName(dn)
	if err != nil {
		return nil, err
	}
	return name.DER()
}
