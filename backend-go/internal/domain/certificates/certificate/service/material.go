package service

import (
	"context"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Material is a certificate's PEM body and chain, with the certificate they belong to.
type Material struct {
	Certificate      *models.Certificate
	ApplicationName  *string
	CertificatePEM   string
	CertificateChain *string
	PrivateKey       *string
}

// readableForMaterial finds a certificate whose body or bundle the actor may read.
func (s *Service) readableForMaterial(ctx context.Context, actor *auth.Identity, l Lookup) (*models.Certificate, error) {
	cert, err := s.find(ctx, actor, l)
	if err != nil {
		return nil, err
	}
	ability, err := s.deps.Permission.Certificates(ctx, actor, cert.ProjectID())
	if err != nil {
		return nil, err
	}
	subject, err := s.permissionSubject(ctx, cert, true)
	if err != nil {
		return nil, err
	}
	if err := s.assertCanRead(ctx, actor, ability, cert, subject); err != nil {
		return nil, err
	}
	if err := cert.AssertMaterialAvailable(); err != nil {
		return nil, err
	}
	return cert, nil
}

// body decrypts the certificate and its chain. Certificates issued before the chain was stored fall
// back to the chain of the CA certificate that signed them.
func (s *Service) body(ctx context.Context, cert *models.Certificate) (string, *string, error) {
	stored, err := s.deps.Store.FindBody(ctx, cert.ID())
	if err != nil {
		return "", nil, err
	}
	if stored == nil {
		return "", nil, errutil.NotFound("Certificate body not found")
	}
	if len(stored.EncryptedCertificate) == 0 {
		return "", nil, errutil.BadRequest("Certificate data not available")
	}
	raw, err := s.deps.Crypto.Decrypt(ctx, cert.ProjectID(), stored.EncryptedCertificate)
	if err != nil {
		return "", nil, err
	}
	parsed, err := models.ParseCertificate(raw)
	if err != nil {
		return "", nil, err
	}
	var chain *string
	switch {
	case stored.EncryptedCertificateChain != nil:
		decrypted, err := s.deps.Crypto.Decrypt(ctx, cert.ProjectID(), stored.EncryptedCertificateChain)
		if err != nil {
			return "", nil, err
		}
		c := string(decrypted)
		chain = &c
	case cert.CaCertID() != nil:
		c, err := s.deps.CaChains.Chain(ctx, *cert.CaCertID())
		if err != nil {
			return "", nil, err
		}
		c = trimmed(c)
		chain = &c
	}
	return models.EncodePEM(parsed), chain, nil
}

// privateKey decrypts the stored private key, or returns nil when none is stored.
func (s *Service) privateKey(ctx context.Context, cert *models.Certificate) (*string, error) {
	sealed, err := s.deps.Store.FindEncryptedPrivateKey(ctx, cert.ID())
	if err != nil || sealed == nil {
		return nil, err
	}
	key, err := s.deps.Crypto.Decrypt(ctx, cert.ProjectID(), sealed)
	if err != nil {
		return nil, err
	}
	k := string(key)
	return &k, nil
}

func (s *Service) GetBody(ctx context.Context, actor *auth.Identity, l Lookup) (*Material, error) {
	cert, err := s.readableForMaterial(ctx, actor, l)
	if err != nil {
		return nil, err
	}
	pem, chain, err := s.body(ctx, cert)
	if err != nil {
		return nil, err
	}
	appName, err := s.applicationName(ctx, cert)
	if err != nil {
		return nil, err
	}
	return &Material{Certificate: cert, ApplicationName: appName, CertificatePEM: pem, CertificateChain: chain}, nil
}

// GetBundle returns the certificate, its chain and its private key when one is stored.
func (s *Service) GetBundle(ctx context.Context, actor *auth.Identity, l Lookup) (*Material, error) {
	m, err := s.GetBody(ctx, actor, l)
	if err != nil {
		return nil, err
	}
	if m.PrivateKey, err = s.privateKey(ctx, m.Certificate); err != nil {
		return nil, err
	}
	return m, nil
}

// GetPrivateKey is allowed by the Application's permissions for a certificate in an Application, and
// by the project role otherwise.
func (s *Service) GetPrivateKey(ctx context.Context, actor *auth.Identity, l Lookup) (*Material, error) {
	cert, err := s.find(ctx, actor, l)
	if err != nil {
		return nil, err
	}
	ability, err := s.deps.Permission.Certificates(ctx, actor, cert.ProjectID())
	if err != nil {
		return nil, err
	}
	subject, err := s.permissionSubject(ctx, cert, false)
	if err != nil {
		return nil, err
	}
	if cert.ApplicationID() != nil {
		allowed, err := s.canViaApplication(ctx, actor, cert, ActionReadPrivateKey)
		if err != nil {
			return nil, err
		}
		if !allowed {
			return nil, errutil.Forbidden("You don't have permission to read this certificate's private key")
		}
	} else if !ability.Can(ActionReadPrivateKey, subject) {
		return nil, forbidden(ActionReadPrivateKey)
	}
	if err := cert.AssertMaterialAvailable(); err != nil {
		return nil, err
	}
	key, err := s.privateKey(ctx, cert)
	if err != nil {
		return nil, err
	}
	if key == nil {
		return nil, errutil.NotFound("Certificate secret for certificate with ID '%s' not found", cert.ID())
	}
	appName, err := s.applicationName(ctx, cert)
	if err != nil {
		return nil, err
	}
	return &Material{Certificate: cert, ApplicationName: appName, PrivateKey: key}, nil
}
