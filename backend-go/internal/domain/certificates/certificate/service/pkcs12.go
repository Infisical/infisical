package service

import (
	"context"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Keystore is a certificate exported as a PKCS#12 file.
type Keystore struct {
	Certificate     *models.Certificate
	ApplicationName *string
	Data            []byte
}

// ExportPKCS12 packs the certificate, its chain and its private key into a password-protected keystore. It needs
// the private key permission, then reads the bundle as GetBundle does.
func (s *Service) ExportPKCS12(ctx context.Context, actor *auth.Identity, l Lookup, password, alias string) (*Keystore, error) {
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
	if cert.ApplicationID() != nil {
		allowed, err := s.canViaApplication(ctx, actor, cert, ActionReadPrivateKey)
		if err != nil {
			return nil, err
		}
		if !allowed {
			return nil, errutil.Forbidden("You don't have permission to read this certificate's private key")
		}
	} else if err := ability.Assert(ActionReadPrivateKey, subject); err != nil {
		return nil, err
	}
	if err := cert.AssertMaterialAvailable(); err != nil {
		return nil, err
	}

	id := cert.ID()
	bundle, err := s.GetBundle(ctx, actor, Lookup{ID: &id})
	if err != nil {
		return nil, err
	}
	if bundle.PrivateKey == nil {
		return nil, errutil.BadRequest("Certificate private key is required for PKCS12 export")
	}
	chain := ""
	if bundle.CertificateChain != nil {
		chain = *bundle.CertificateChain
	}
	if models.IsCompositeSigned(bundle.CertificatePEM, chain) {
		return nil, errutil.BadRequest("Infisical exports certificates with a composite certificate anywhere in their chain as PEM only, and this certificate or its chain has one. Use PEM format instead.")
	}
	data, err := models.EncodePKCS12(models.PKCS12Input{
		CertificatePEM: bundle.CertificatePEM, ChainPEM: chain, PrivateKeyPEM: *bundle.PrivateKey, Password: password, Alias: alias,
	})
	if err != nil {
		return nil, err
	}
	return &Keystore{Certificate: bundle.Certificate, ApplicationName: bundle.ApplicationName, Data: data}, nil
}
