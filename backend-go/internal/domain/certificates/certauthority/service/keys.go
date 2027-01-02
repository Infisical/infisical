package service

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // RFC 5280 key identifier method 1, the one TS issues
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"fmt"
	"math/big"
	"time"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/x509util"
)

// subjectKeyID is the SHA-1 of the subjectPublicKey bits, the identifier @peculiar/x509 writes.
func subjectKeyID(pub crypto.PublicKey) ([]byte, error) {
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return nil, err
	}
	var spki struct {
		Algorithm pkix.AlgorithmIdentifier
		PublicKey asn1.BitString
	}
	if _, err := asn1.Unmarshal(der, &spki); err != nil {
		return nil, err
	}
	sum := sha1.Sum(spki.PublicKey.Bytes) //nolint:gosec // identifier, not a security boundary
	return sum[:], nil
}

// sealPrivateKey encrypts the key as PKCS#8 DER with the project's certificate KMS key.
func (s *Service) sealPrivateKey(ctx context.Context, projectID string, key crypto.Signer) ([]byte, error) {
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, fmt.Errorf("certauthority: encoding CA key: %w", err)
	}
	return s.deps.Keys.Encrypt(ctx, projectID, der)
}

// caSigner loads the CA's signing key. Keys held in an HSM or AWS KMS are not reachable from here.
func (s *Service) caSigner(ctx context.Context, from pgtx.ReadFrom, ca *models.CA) (crypto.Signer, *models.Secret, error) {
	secret, err := s.deps.Store.FindSecret(ctx, from, ca.ID())
	if err != nil {
		return nil, nil, err
	}
	if secret == nil {
		return nil, nil, errutil.NotFound("CA secret for CA with ID '%s' not found", ca.ID())
	}
	if secret.KeySource.IsExternal() {
		return nil, nil, errutil.NotImplemented("Certificate authority '%s' signs with a key held in %s, which this server cannot use yet", ca.Name(), secret.KeySource)
	}
	der, err := s.deps.Keys.Decrypt(ctx, ca.ProjectID(), secret.EncryptedPrivateKey)
	if err != nil {
		return nil, nil, err
	}
	key, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return nil, nil, fmt.Errorf("certauthority: decoding CA key: %w", err)
	}
	signer, ok := key.(crypto.Signer)
	if !ok {
		return nil, nil, fmt.Errorf("certauthority: CA key of type %T cannot sign", key)
	}
	return signer, secret, nil
}

// maxPathLen maps the stored path length (nil or -1 is unlimited) onto x509's two fields.
func maxPathLen(stored *int) (int, bool) {
	if stored == nil || *stored < 0 {
		return -1, false
	}
	return *stored, *stored == 0
}

type caCertificateInput struct {
	Signer        crypto.Signer
	KeyAlgorithm  x509util.KeyAlgorithm
	SubjectDER    []byte
	NotBefore     time.Time
	NotAfter      time.Time
	MaxPathLength *int
	SerialNumber  string
}

// selfSignedCACertificate builds a root CA certificate: basic constraints and key usage critical, plus a
// subject key identifier, the extensions TS writes.
func selfSignedCACertificate(in caCertificateInput) (*x509.Certificate, []byte, error) {
	serial, ok := x509util.SerialToBigInt(in.SerialNumber)
	if !ok {
		return nil, nil, fmt.Errorf("certauthority: invalid serial %q", in.SerialNumber)
	}
	ski, err := subjectKeyID(in.Signer.Public())
	if err != nil {
		return nil, nil, err
	}
	pathLen, pathLenZero := maxPathLen(in.MaxPathLength)
	tmpl := &x509.Certificate{
		SerialNumber: serial, RawSubject: in.SubjectDER, NotBefore: in.NotBefore, NotAfter: in.NotAfter,
		BasicConstraintsValid: true, IsCA: true, MaxPathLen: pathLen, MaxPathLenZero: pathLenZero,
		KeyUsage:           x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		SubjectKeyId:       ski,
		SignatureAlgorithm: x509util.SignatureAlgorithm(in.KeyAlgorithm),
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, in.Signer.Public(), in.Signer)
	if err != nil {
		return nil, nil, fmt.Errorf("certauthority: signing CA certificate: %w", err)
	}
	cert, err := x509.ParseCertificate(der)
	return cert, der, err
}

// nextCrlNumber keeps CRL numbers increasing across regenerations and pods: at least one more than
// the last, and never behind the clock in seconds.
func nextCrlNumber(previous int64, now time.Time) int64 {
	return max(previous+1, now.Unix())
}

type crlInput struct {
	Signer       crypto.Signer
	KeyAlgorithm x509util.KeyAlgorithm
	// Issuer is the active CA certificate, nil before the CA has one.
	Issuer     *x509.Certificate
	IssuerDN   []byte
	Number     int64
	ThisUpdate time.Time
	NextUpdate time.Time
	Revoked    []RevokedCertificate
}

func buildCrl(in crlInput) ([]byte, error) {
	issuer := &x509.Certificate{RawSubject: in.IssuerDN, KeyUsage: x509.KeyUsageCRLSign}
	if in.Issuer != nil {
		issuer = &x509.Certificate{RawSubject: in.Issuer.RawSubject, SubjectKeyId: in.Issuer.SubjectKeyId, KeyUsage: x509.KeyUsageCRLSign}
	}
	if len(issuer.SubjectKeyId) == 0 {
		ski, err := subjectKeyID(in.Signer.Public())
		if err != nil {
			return nil, err
		}
		issuer.SubjectKeyId = ski
	}
	entries := make([]x509.RevocationListEntry, 0, len(in.Revoked))
	for _, r := range in.Revoked {
		serial, ok := x509util.SerialToBigInt(r.SerialNumber)
		if !ok {
			continue
		}
		entries = append(entries, x509.RevocationListEntry{SerialNumber: serial, RevocationTime: r.RevokedAt, ReasonCode: r.ReasonCode})
	}
	der, err := x509.CreateRevocationList(rand.Reader, &x509.RevocationList{
		SignatureAlgorithm: x509util.SignatureAlgorithm(in.KeyAlgorithm), RevokedCertificateEntries: entries,
		Number: big.NewInt(in.Number), ThisUpdate: in.ThisUpdate, NextUpdate: in.NextUpdate,
	}, issuer, in.Signer)
	if err != nil {
		return nil, fmt.Errorf("certauthority: signing CRL: %w", err)
	}
	return der, nil
}

// crlNextUpdate is the CRL validity end: the configured days, cut short by the CA's own expiry.
func crlNextUpdate(now time.Time, validityDays int, caNotAfter *time.Time) (time.Time, error) {
	next := now.AddDate(0, 0, validityDays)
	if caNotAfter != nil && caNotAfter.Before(next) {
		next = *caNotAfter
	}
	if !next.After(now) {
		return time.Time{}, errutil.BadRequest("Failed to regenerate the CRL because the CA certificate has expired. Renew the CA first.")
	}
	return next, nil
}

// issuedCACert is a CA certificate ready to store: sealed certificate and chain plus what the CA row records.
type issuedCACert struct {
	Cert                 *x509.Certificate
	SerialNumber         string
	EncryptedCertificate []byte
	EncryptedChain       []byte
}

// sealCACert encrypts the certificate DER and its PEM chain (empty for a root) with the project key.
func (s *Service) sealCACert(ctx context.Context, projectID string, der []byte, chainPEM []byte) (*issuedCACert, error) {
	encCert, err := s.deps.Keys.Encrypt(ctx, projectID, der)
	if err != nil {
		return nil, err
	}
	if chainPEM == nil {
		chainPEM = []byte{}
	}
	encChain, err := s.deps.Keys.Encrypt(ctx, projectID, chainPEM)
	if err != nil {
		return nil, err
	}
	return &issuedCACert{EncryptedCertificate: encCert, EncryptedChain: encChain}, nil
}

type crlIssuer struct{ Cert *x509.Certificate }

func (c *crlIssuer) cert() *x509.Certificate {
	if c == nil {
		return nil
	}
	return c.Cert
}
