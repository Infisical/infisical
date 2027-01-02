package service

import (
	"context"
	"crypto"
	"crypto/x509"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// CertificateKeys decrypts certificate data with the project's certificate KMS key.
type CertificateKeys interface {
	DecryptCertificateData(ctx context.Context, projectID string, cipherText []byte) ([]byte, error)
}

// PublicKey is a signer's public key as DER SPKI with its algorithm.
type PublicKey struct {
	Signer    *models.Signer
	DER       []byte
	Algorithm string
}

func (s *Service) certificateMaterial(ctx context.Context, certificateID uuid.UUID) (*models.CertificateMaterial, error) {
	material, err := s.deps.Store.FindCertificateMaterial(ctx, certificateID)
	if err != nil {
		return nil, err
	}
	if material == nil {
		return nil, errutil.NotFound("Signer certificate %s not found", certificateID)
	}
	return material, nil
}

func (s *Service) decryptCertificate(ctx context.Context, signer *models.Signer, material *models.CertificateMaterial) (*x509.Certificate, error) {
	if len(material.EncryptedCertificate) == 0 {
		return nil, errutil.BadRequest("Certificate body not found for signer '%s'.", signer.Name())
	}
	raw, err := s.deps.Keys.DecryptCertificateData(ctx, signer.ProjectID(), material.EncryptedCertificate)
	if err != nil {
		return nil, err
	}
	cert, err := models.ParseCertificate(raw)
	if err != nil {
		return nil, errutil.InternalServer("Failed to parse the signer certificate").WithErrf("codesigning.decryptCertificate(%s): %w", signer.ID(), err)
	}
	return cert, nil
}

// privateKey decrypts an Infisical-held certificate private key.
func (s *Service) privateKey(ctx context.Context, signer *models.Signer, material *models.CertificateMaterial) ([]byte, error) {
	if len(material.EncryptedPrivateKey) == 0 {
		return nil, errutil.NotFound("Certificate secret for certificate with ID '%s' not found", material.CertificateID)
	}
	return s.deps.Keys.DecryptCertificateData(ctx, signer.ProjectID(), material.EncryptedPrivateKey)
}

// PublicKey returns the public key of the signer's certificate.
func (s *Service) PublicKey(ctx context.Context, actor *auth.Identity, signerID uuid.UUID) (*PublicKey, error) {
	signer, err := s.authorize(ctx, actor, signerID, models.ActionRead)
	if err != nil {
		return nil, err
	}
	if !signer.HasCertificate() {
		return nil, errutil.BadRequest("Signer '%s' has no certificate attached yet.", signer.Name())
	}
	material, err := s.certificateMaterial(ctx, *signer.CertificateID())
	if err != nil {
		return nil, err
	}
	var pub any
	if material.IsHSM() {
		cert, err := s.decryptCertificate(ctx, signer, material)
		if err != nil {
			return nil, err
		}
		pub = cert.PublicKey
	} else {
		pemKey, err := s.privateKey(ctx, signer, material)
		if err != nil {
			return nil, err
		}
		key, err := models.ParsePrivateKeyPEM(pemKey)
		signerKey, ok := key.(crypto.Signer)
		if err != nil || !ok {
			return nil, errutil.BadRequest("Public key derivation is not supported for this certificate's key type. PQC certificates cannot be used as code signers.")
		}
		pub = signerKey.Public()
	}
	algorithm, err := models.PublicKeyAlgorithm(pub)
	if err != nil {
		return nil, err
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return nil, errutil.BadRequest("Unsupported key type: %T", pub)
	}
	return &PublicKey{Signer: signer, DER: der, Algorithm: algorithm}, nil
}

// ExportedCertificate is the signer's leaf certificate as PEM.
type ExportedCertificate struct {
	Signer       *models.Signer
	PEM          string
	SerialNumber string
}

// ExportCertificate returns the signer's leaf certificate.
func (s *Service) ExportCertificate(ctx context.Context, actor *auth.Identity, signerID uuid.UUID) (*ExportedCertificate, error) {
	signer, err := s.authorize(ctx, actor, signerID, models.ActionExportCertificate)
	if err != nil {
		return nil, err
	}
	if !signer.HasCertificate() {
		return nil, errutil.BadRequest("Signer '%s' has no certificate attached yet.", signer.Name())
	}
	material, err := s.deps.Store.FindCertificateMaterial(ctx, *signer.CertificateID())
	if err != nil {
		return nil, err
	}
	if material == nil {
		return nil, errutil.BadRequest("Certificate body not found for signer '%s'.", signer.Name())
	}
	cert, err := s.decryptCertificate(ctx, signer, material)
	if err != nil {
		return nil, err
	}
	return &ExportedCertificate{Signer: signer, PEM: models.CertificatePEM(cert), SerialNumber: models.SerialHex(cert)}, nil
}
