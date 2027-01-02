package service

import (
	"bytes"
	"context"
	"crypto/x509"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/x509util"
)

// SigningConfigs records how an intermediate CA gets its certificate: importing one makes it manual,
// generating one under an internal parent makes it internal.
type SigningConfigs interface {
	EnsureManual(ctx context.Context, internalCaID uuid.UUID) error
	UseInternalParent(ctx context.Context, internalCaID, parentCaID uuid.UUID) error
}

type ImportInput struct {
	Certificate      string
	CertificateChain string
}

// orderedChain verifies that cert chains through every certificate in pool, each signed by the next,
// and returns [cert, parent, ..., top].
func orderedChain(cert *x509.Certificate, pool []*x509.Certificate) ([]*x509.Certificate, bool) {
	out := []*x509.Certificate{cert}
	remaining := append([]*x509.Certificate(nil), pool...)
	current := cert
	for len(remaining) > 0 {
		next := -1
		for i, candidate := range remaining {
			if bytes.Equal(current.RawIssuer, candidate.RawSubject) && current.CheckSignatureFrom(candidate) == nil {
				next = i
				break
			}
		}
		if next < 0 {
			return nil, false
		}
		current = remaining[next]
		out = append(out, current)
		remaining = append(remaining[:next], remaining[next+1:]...)
	}
	return out, true
}

// Import installs a certificate signed outside Infisical on an intermediate CA.
func (s *Service) Import(ctx context.Context, actor *auth.Identity, id uuid.UUID, in ImportInput) (*models.CA, error) {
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
	if !ca.IsInternal() {
		return nil, caTypeMismatch(id, ca.Type())
	}
	internal := ca.Internal()
	if internal.Type == models.InternalRoot {
		return nil, errutil.BadRequest("Root CAs sign their own certificate, so you can't import one. To have another CA sign this CA, import a cross-signed certificate instead.")
	}
	if internal.ParentCaID != nil {
		return nil, errutil.BadRequest("Cannot import certificate to intermediate CA chained to internal parent CA")
	}
	plan, _, err := s.plan(ctx, ca.ProjectID())
	if err != nil {
		return nil, err
	}
	if !plan.Has(licensemodels.FeaturePkiExternalIntermediateCa) {
		return nil, errutil.BadRequest("Failed to import an externally signed certificate for this intermediate CA due to plan restriction. Upgrade plan to use externally signed intermediate CAs.")
	}

	saved, err := s.installSignedCertificate(ctx, ca, signedCertificate{
		Certificate: in.Certificate, CertificateChain: in.CertificateChain, Trigger: models.CrlTriggerCaCertificateImport,
	})
	if err != nil {
		return nil, err
	}
	if s.deps.SigningConfigs != nil {
		if err := s.deps.SigningConfigs.EnsureManual(ctx, internal.ID); err != nil {
			return nil, err
		}
	}
	return saved, nil
}

// signedCertificate is a CA certificate signed by another CA, ready to install. ParentCaID names the
// internal CA that signed it; when nil, a project CA whose certificate signed it becomes the parent.
type signedCertificate struct {
	Certificate      string
	CertificateChain string
	ParentCaID       *uuid.UUID
	Trigger          models.CrlTrigger
}

// installSignedCertificate validates a certificate signed for the CA's key and subject and makes it the
// active one (importCertToCa after its access checks).
func (s *Service) installSignedCertificate(ctx context.Context, ca *models.CA, in signedCertificate) (*models.CA, error) {
	internal := ca.Internal()
	var current *CertChain
	var err error
	if internal.ActiveCaCertID != nil {
		if current, err = s.activeCertChain(ctx, ca); err != nil {
			return nil, err
		}
	}
	cert, err := x509util.ParseCertificatePEMChecked(in.Certificate)
	var mismatch *x509util.SignatureAlgorithmMismatchError
	if errors.As(err, &mismatch) {
		return nil, errutil.BadRequest("%s", mismatch.Error())
	}
	if err != nil {
		return nil, errutil.BadRequest("Failed to parse certificate")
	}
	var maxPathLength *int
	if cert.BasicConstraintsValid && (cert.MaxPathLen > 0 || cert.MaxPathLenZero) {
		pl := cert.MaxPathLen
		maxPathLength = &pl
	}
	if mismatches := x509util.ImportMismatches(cert, x509util.CAConfig{
		CommonName: internal.CommonName, Organization: internal.Organization, OU: internal.OU,
		Country: internal.Country, Province: internal.Province, Locality: internal.Locality, MaxPathLength: internal.MaxPathLength,
	}); len(mismatches) > 0 {
		return nil, errutil.BadRequest("%s", x509util.ImportMismatchMessage(mismatches))
	}
	pool, ok, err := parseCrossSignedPEMs(in.CertificateChain)
	if err != nil {
		return nil, err
	}
	if !ok || len(pool) == 0 {
		return nil, errutil.BadRequest("Failed to parse certificate chain")
	}
	chain, ok := orderedChain(cert, pool)
	if !ok {
		return nil, errutil.BadRequest("Invalid certificate chain")
	}
	parentCaID := in.ParentCaID
	if parentCaID == nil {
		if parentCaID, err = s.parentInProject(ctx, ca.ProjectID(), chain[1]); err != nil {
			return nil, err
		}
	}
	isParentChanging := parentCaID != nil && (internal.ParentCaID == nil || *internal.ParentCaID != *parentCaID)
	if current != nil {
		currentDN, err := x509util.NameFromDER(current.Parsed.RawSubject)
		if err != nil {
			return nil, err
		}
		nextDN, err := x509util.NameFromDER(cert.RawSubject)
		if err != nil {
			return nil, err
		}
		if currentDN.String() != nextDN.String() {
			return nil, errutil.BadRequest("The certificate subject '%s' must exactly match the CA's current certificate subject '%s', including the order of its fields. Certificates already issued by this CA name the current subject as their issuer, so changing it would break their revocation checks.", nextDN.String(), currentDN.String())
		}
	}
	sealed, err := s.sealCACert(ctx, ca.ProjectID(), cert.Raw, []byte(in.CertificateChain))
	if err != nil {
		return nil, err
	}
	signer, secret, err := s.caSigner(ctx, pgtx.Replica, ca)
	if err != nil {
		return nil, err
	}
	caSPKI, err := x509.MarshalPKIXPublicKey(signer.Public())
	if err != nil {
		return nil, err
	}
	if !bytes.Equal(caSPKI, cert.RawSubjectPublicKeyInfo) {
		return nil, errutil.BadRequest("CA and certificate public key do not match")
	}
	version := 1
	if current != nil {
		version = current.Version + 1
	}
	var saved *models.CA
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if isParentChanging {
			id := ca.ID()
			if err := assertCrossSignedAllowSubCa(ctx, st, *parentCaID, &id, s.deps.Now()); err != nil {
				return err
			}
		}
		row, err := st.CAs.CreateCert(ctx, &models.Cert{
			CaID: ca.ID(), EncryptedCertificate: sealed.EncryptedCertificate, EncryptedCertificateChain: sealed.EncryptedChain,
			Version: version, CaSecretID: secret.ID,
		})
		if err != nil {
			return err
		}
		noLimit := -1
		if maxPathLength == nil {
			maxPathLength = &noLimit
		}
		if err := ca.InstallCertificate(models.InstalledCertificate{
			CertID: row.ID, SerialNumber: x509util.SerialToHex(cert.SerialNumber), NotBefore: cert.NotBefore,
			NotAfter: cert.NotAfter, MaxPathLength: maxPathLength, ParentCaID: parentCaID,
		}); err != nil {
			return err
		}
		saved, err = st.CAs.Save(ctx, ca)
		return err
	})
	if err != nil {
		return nil, err
	}
	s.rebuildCrlAfterChange(ctx, saved, in.Trigger)
	return saved, nil
}

// parentInProject is the project CA whose active certificate is parent, when there is one.
func (s *Service) parentInProject(ctx context.Context, projectID string, parent *x509.Certificate) (*uuid.UUID, error) {
	internalType := models.TypeInternal
	cas, err := s.deps.Store.ListByProject(ctx, projectID, &internalType)
	if err != nil {
		return nil, err
	}
	serial := x509util.SerialToHex(parent.SerialNumber)
	for _, candidate := range cas {
		ci := candidate.Internal()
		if ci.SerialNumber == nil || *ci.SerialNumber != serial || ci.ActiveCaCertID == nil {
			continue
		}
		c, err := s.activeCertChain(ctx, candidate)
		if err != nil {
			return nil, err
		}
		if bytes.Equal(c.Parsed.Raw, parent.Raw) {
			id := candidate.ID()
			return &id, nil
		}
	}
	return nil, nil //nolint:nilnil // no parent in the project is the common case
}
