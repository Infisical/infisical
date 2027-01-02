package service_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/agentvault/agentproxyca/service"
	agentproxycatest "github.com/infisical/api/internal/domain/agentvault/agentproxyca/testing"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type xorCipher struct{}

func (xorCipher) Encrypt(p []byte) ([]byte, error) { return xor(p), nil }
func (xorCipher) Decrypt(p []byte) ([]byte, error) { return xor(p), nil }

func xor(p []byte) []byte {
	out := make([]byte, len(p))
	for i, b := range p {
		out[i] = b ^ 0x5a
	}
	return out
}

type ciphers struct{}

func (ciphers) OrganizationCipher(context.Context, string) (service.Cipher, error) {
	return xorCipher{}, nil
}

type license struct{ enabled bool }

func (l license) HasFeature(_ context.Context, _ string, feature licensemodels.PlanFeature) bool {
	return l.enabled && feature == licensemodels.FeatureSecretsBrokering
}

type membership struct{ err error }

func (m membership) AssertMember(context.Context, *auth.Identity) error { return m.err }

type harness struct {
	svc   *service.Service
	store *agentproxycatest.FakeStore
	actor *auth.Identity
	now   time.Time
}

func newHarness(t *testing.T, lic license, member membership) *harness {
	t.Helper()
	fake := agentproxycatest.NewFakeStore()
	h := &harness{store: fake, now: time.Date(2026, 6, 1, 10, 0, 0, 0, time.UTC),
		actor: &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.New(), OrgID: uuid.New()}}
	h.svc = service.New(context.Background(), slog.Default(), &service.Deps{
		Tx:      pgtx.NewInMemoryRunner(service.Stores{Configs: fake}, fake.Snapshot),
		Configs: fake, OrgCiphers: ciphers{}, License: lic, Membership: member,
		Now: func() time.Time { return h.now },
	})
	return h
}

func publicKeyPEM(t *testing.T, key any) string {
	t.Helper()
	der, err := x509.MarshalPKIXPublicKey(key)
	require.NoError(t, err)
	return string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
}

func parsePEM(t *testing.T, s string) *x509.Certificate {
	t.Helper()
	block, _ := pem.Decode([]byte(s))
	require.NotNil(t, block)
	certificate, err := x509.ParseCertificate(block.Bytes)
	require.NoError(t, err)
	return certificate
}

func requireBadRequest(t *testing.T, err error, message string) {
	t.Helper()
	var appErr *errutil.Error
	require.True(t, errors.As(err, &appErr), "got %v", err)
	require.Equal(t, 400, appErr.Status)
	require.Equal(t, message, appErr.Message)
}

func TestGetRootCA_CreatesOnceAndReuses(t *testing.T) {
	h := newHarness(t, license{enabled: true}, membership{})

	first, err := h.svc.GetRootCA(context.Background(), h.actor)
	require.NoError(t, err)
	second, err := h.svc.GetRootCA(context.Background(), h.actor)
	require.NoError(t, err)

	require.Equal(t, 1, h.store.Count())
	require.Equal(t, first.SerialNumber, second.SerialNumber)
	require.Equal(t, "EC_prime256v1", first.KeyAlgorithm)
	require.Equal(t, h.now.AddDate(10, 0, 0), first.Expiration)
	root := parsePEM(t, first.Certificate)
	require.True(t, root.IsCA)
	require.Equal(t, "Infisical Agent Proxy Root CA", root.Subject.CommonName)
	require.Equal(t, []string{h.actor.OrgID.String()}, root.Subject.Organization)
	require.Equal(t, x509.ECDSA, root.PublicKeyAlgorithm)
	require.Len(t, first.SerialNumber, 40)
}

func TestSignIntermediate_ChainsToRootForAWeek(t *testing.T) {
	h := newHarness(t, license{enabled: true}, membership{})
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)

	intermediate, err := h.svc.SignIntermediate(context.Background(), h.actor, publicKeyPEM(t, &key.PublicKey))
	require.NoError(t, err)
	root, err := h.svc.GetRootCA(context.Background(), h.actor)
	require.NoError(t, err)

	certificate := parsePEM(t, intermediate.CertificatePEM)
	require.NoError(t, certificate.CheckSignatureFrom(parsePEM(t, root.Certificate)))
	require.True(t, certificate.IsCA)
	require.True(t, certificate.MaxPathLenZero)
	require.Equal(t, "Infisical Agent Proxy Intermediate CA", certificate.Subject.CommonName)
	require.Equal(t, h.now.Add(7*24*time.Hour+2*time.Minute), intermediate.Expiration)
	require.Equal(t, h.now, intermediate.IssuedAt)
	require.True(t, key.PublicKey.Equal(certificate.PublicKey))
}

func TestSignIntermediate_Rejections(t *testing.T) {
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	p384, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	require.NoError(t, err)
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)

	t.Run("plan without secrets brokering creates no root CA", func(t *testing.T) {
		h := newHarness(t, license{enabled: false}, membership{})
		_, err := h.svc.SignIntermediate(context.Background(), h.actor, publicKeyPEM(t, &ecKey.PublicKey))
		requireBadRequest(t, err, "Failed to use secrets brokering due to plan restriction. Upgrade your plan to use the agent proxy.")
		_, err = h.svc.GetRootCA(context.Background(), h.actor)
		require.Error(t, err)
		require.Equal(t, 0, h.store.Count())
	})

	t.Run("an actor outside the org creates no root CA", func(t *testing.T) {
		denied := errutil.Forbidden("not a member")
		h := newHarness(t, license{enabled: true}, membership{err: denied})
		_, err := h.svc.SignIntermediate(context.Background(), h.actor, publicKeyPEM(t, &ecKey.PublicKey))
		require.ErrorIs(t, err, denied)
		require.Equal(t, 0, h.store.Count())
	})

	for name, key := range map[string]string{
		"RSA key":     publicKeyPEM(t, &rsaKey.PublicKey),
		"P-384 key":   publicKeyPEM(t, &p384.PublicKey),
		"not a PEM":   "hello",
		"garbage PEM": string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: []byte("x")})),
	} {
		t.Run("rejects "+name, func(t *testing.T) {
			h := newHarness(t, license{enabled: true}, membership{})
			_, err := h.svc.SignIntermediate(context.Background(), h.actor, key)
			requireBadRequest(t, err, "Invalid public key: must be an ECDSA P-256 public key in PEM format")
		})
	}

	t.Run("an expired root signs nothing", func(t *testing.T) {
		h := newHarness(t, license{enabled: true}, membership{})
		_, err := h.svc.GetRootCA(context.Background(), h.actor)
		require.NoError(t, err)
		h.now = h.now.AddDate(11, 0, 0)
		_, err = h.svc.SignIntermediate(context.Background(), h.actor, publicKeyPEM(t, &ecKey.PublicKey))
		requireBadRequest(t, err, "The organization's agent proxy root CA has expired and can no longer sign intermediate certificates.")
	})

	t.Run("an intermediate never outlives the root", func(t *testing.T) {
		h := newHarness(t, license{enabled: true}, membership{})
		root, err := h.svc.GetRootCA(context.Background(), h.actor)
		require.NoError(t, err)
		h.now = root.Expiration.Add(-24 * time.Hour)
		intermediate, err := h.svc.SignIntermediate(context.Background(), h.actor, publicKeyPEM(t, &ecKey.PublicKey))
		require.NoError(t, err)
		require.Equal(t, parsePEM(t, root.Certificate).NotAfter, intermediate.Expiration)
	})
}
