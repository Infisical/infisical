package service

import (
	"context"
	"crypto/x509"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/x509util"
)

// CertChain is one CA certificate with the chain that was stored with it, PEM encoded.
type CertChain struct {
	CertID           uuid.UUID
	Version          int
	Certificate      string
	CertificateChain string
	SerialNumber     string
	Parsed           *x509.Certificate
}

func (s *Service) decryptCertChain(ctx context.Context, projectID string, row *models.Cert) (*CertChain, error) {
	der, err := s.deps.Keys.Decrypt(ctx, projectID, row.EncryptedCertificate)
	if err != nil {
		return nil, err
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, fmt.Errorf("certauthority: parsing stored CA certificate %s: %w", row.ID, err)
	}
	chain, err := s.deps.Keys.Decrypt(ctx, projectID, row.EncryptedCertificateChain)
	if err != nil {
		return nil, err
	}
	return &CertChain{
		CertID: row.ID, Version: row.Version, Certificate: x509util.CertificatePEM(der),
		CertificateChain: string(chain), SerialNumber: x509util.SerialToHex(cert.SerialNumber), Parsed: cert,
	}, nil
}

// certChain loads one of the CA's certificates; a certificate of another CA is not found.
func (s *Service) certChain(ctx context.Context, ca *models.CA, certID uuid.UUID) (*CertChain, error) {
	row, err := s.deps.Store.FindCert(ctx, pgtx.Replica, certID)
	if err != nil {
		return nil, err
	}
	if row == nil || row.CaID != ca.ID() {
		return nil, errutil.NotFound("Certificate with ID '%s' not found for CA with ID '%s'", certID, ca.ID())
	}
	return s.decryptCertChain(ctx, ca.ProjectID(), row)
}

func (s *Service) allCertChains(ctx context.Context, ca *models.CA) ([]*CertChain, error) {
	rows, err := s.deps.Store.ListCerts(ctx, ca.ID())
	if err != nil {
		return nil, err
	}
	out := make([]*CertChain, 0, len(rows))
	for _, row := range rows {
		c, err := s.decryptCertChain(ctx, ca.ProjectID(), row)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, nil
}

func (s *Service) activeCertChain(ctx context.Context, ca *models.CA) (*CertChain, error) {
	active := ca.Internal().ActiveCaCertID
	if active == nil {
		return nil, errutil.BadRequest("CA does not have a certificate installed")
	}
	row, err := s.deps.Store.FindCert(ctx, pgtx.Replica, *active)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, errutil.NotFound("CA certificate not found")
	}
	return s.decryptCertChain(ctx, ca.ProjectID(), row)
}

// loadPublicInternal finds an internal CA for the unauthenticated trust-material routes.
func (s *Service) loadPublicInternal(ctx context.Context, id uuid.UUID) (*models.CA, error) {
	ca, err := s.deps.Store.FindByID(ctx, pgtx.Replica, id)
	if err != nil {
		return nil, err
	}
	if ca == nil {
		return nil, caNotFound(id)
	}
	if !ca.IsInternal() {
		return nil, errutil.NotFound("CA with ID '%s' not found", id)
	}
	return ca, nil
}

// ListCerts is every certificate the CA has had, oldest version first.
func (s *Service) ListCerts(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.CA, []*CertChain, error) {
	ca, err := s.loadInternal(ctx, actor, pgtx.Replica, id, ActionRead)
	if err != nil {
		return nil, nil, err
	}
	certs, err := s.allCertChains(ctx, ca)
	return ca, certs, err
}

func (s *Service) ListCertsPublic(ctx context.Context, id uuid.UUID) (*models.CA, []*CertChain, error) {
	ca, err := s.loadPublicInternal(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	certs, err := s.allCertChains(ctx, ca)
	return ca, certs, err
}

// ActiveCert is the CA's current certificate. A CA without one is refused before its resource
// permission is checked, as TS does.
func (s *Service) ActiveCert(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.CA, *CertChain, error) {
	ca, err := s.deps.Store.FindByID(ctx, pgtx.Replica, id)
	if err != nil {
		return nil, nil, err
	}
	if ca == nil {
		return nil, nil, caNotFound(id)
	}
	if err := s.assertInActorOrg(ctx, actor, ca); err != nil {
		return nil, nil, err
	}
	if !ca.IsInternal() {
		return nil, nil, caTypeMismatch(id, ca.Type())
	}
	if ca.Internal().ActiveCaCertID == nil {
		return nil, nil, errutil.BadRequest("CA does not have a certificate installed")
	}
	if err := s.deps.Access.AssertCA(ctx, actor, ca.ProjectID(), ca.ID(), ca.Name(), ActionRead); err != nil {
		return nil, nil, err
	}
	cert, err := s.activeCertChain(ctx, ca)
	return ca, cert, err
}

func (s *Service) ActiveCertPublic(ctx context.Context, id uuid.UUID) (*models.CA, *CertChain, error) {
	ca, err := s.loadPublicInternal(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	cert, err := s.activeCertChain(ctx, ca)
	return ca, cert, err
}

// CertDetail is one CA certificate with the validity and path length read from it.
type CertDetail struct {
	*CertChain
	NotBefore     time.Time
	NotAfter      time.Time
	MaxPathLength *int
	ParentCaID    *uuid.UUID
}

func certDetail(ca *models.CA, c *CertChain) *CertDetail {
	d := &CertDetail{CertChain: c, NotBefore: c.Parsed.NotBefore, NotAfter: c.Parsed.NotAfter, ParentCaID: ca.Internal().ParentCaID}
	if c.Parsed.BasicConstraintsValid && c.Parsed.IsCA {
		pathLen := c.Parsed.MaxPathLen
		if pathLen == 0 && !c.Parsed.MaxPathLenZero {
			pathLen = -1
		}
		d.MaxPathLength = &pathLen
	}
	return d
}

func (s *Service) CertByID(ctx context.Context, actor *auth.Identity, id, certID uuid.UUID) (*models.CA, *CertDetail, error) {
	ca, err := s.loadInternal(ctx, actor, pgtx.Replica, id, ActionRead)
	if err != nil {
		return nil, nil, err
	}
	c, err := s.certChain(ctx, ca, certID)
	if err != nil {
		return nil, nil, err
	}
	return ca, certDetail(ca, c), nil
}

func (s *Service) CertByIDPublic(ctx context.Context, id, certID uuid.UUID) (*models.CA, *CertDetail, error) {
	ca, err := s.loadPublicInternal(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	c, err := s.certChain(ctx, ca, certID)
	if err != nil {
		return nil, nil, err
	}
	return ca, certDetail(ca, c), nil
}

// CertDER is the raw certificate for the unauthenticated /der route.
func (s *Service) CertDER(ctx context.Context, id, certID uuid.UUID) ([]byte, error) {
	row, err := s.deps.Store.FindCert(ctx, pgtx.Replica, certID)
	if err != nil {
		return nil, err
	}
	if row == nil || row.CaID != id {
		return nil, errutil.NotFound("Ca certificate with ID '%s' not found for CA with ID '%s'", certID, id)
	}
	ca, err := s.deps.Store.FindByID(ctx, pgtx.Replica, id)
	if err != nil {
		return nil, err
	}
	if ca == nil {
		return nil, caNotFound(id)
	}
	return s.deps.Keys.Decrypt(ctx, ca.ProjectID(), row.EncryptedCertificate)
}
