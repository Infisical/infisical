package models

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
)

func TestFromKmsKey_OnlyProjectInternalNonReservedKeysAreCmeks(t *testing.T) {
	projectID := "p1"
	assert.Nil(t, FromKmsKey(nil))
	assert.Nil(t, FromKmsKey(&kmsmodels.KmsKeyDetails{ProjectID: &projectID, IsReserved: true}))
	assert.Nil(t, FromKmsKey(&kmsmodels.KmsKeyDetails{ProjectID: &projectID, IsExternal: true}))
	assert.Nil(t, FromKmsKey(&kmsmodels.KmsKeyDetails{}))
	key := FromKmsKey(&kmsmodels.KmsKeyDetails{ProjectID: &projectID, EncryptionAlgorithm: kmsmodels.AlgorithmAES256GCM, Version: 2})
	require.NotNil(t, key)
	assert.Equal(t, "p1", key.ProjectID)
	assert.Equal(t, 2, key.Version)
}

func TestKey_PublishingIsForJwkSigningKeysOnly(t *testing.T) {
	id := uuid.New()
	signing := &Key{ID: id, KeyUsage: kmsmodels.KeyUsageSignVerify, Algorithm: kmsmodels.AlgorithmRSA4096, Version: 3, IsPublicKeyPublished: true}
	require.NotNil(t, signing.JWKKeyID())
	assert.Equal(t, id.String()+":v3", *signing.JWKKeyID())
	assert.Equal(t, "https://app.example.com/api/v1/kms/keys/"+id.String()+"/jwks.json", *signing.JWKSURL("https://app.example.com"))
	assert.Nil(t, signing.JWKSURL(""))

	for _, key := range []*Key{
		{KeyUsage: kmsmodels.KeyUsageSignVerify, Algorithm: kmsmodels.AlgorithmMLDSA65},
		{KeyUsage: kmsmodels.KeyUsageEncryptDecrypt, Algorithm: kmsmodels.AlgorithmAES256GCM},
		{KeyUsage: kmsmodels.KeyUsageEncapsulateDecapsulate, Algorithm: kmsmodels.AlgorithmMLKEM768},
	} {
		assert.False(t, key.CanPublishPublicKey(), key.Algorithm)
		assert.Nil(t, key.JWKKeyID())
		assert.Nil(t, key.JWKSURL("https://app.example.com"))
	}
	assert.True(t, IsPQCAlgorithm(kmsmodels.AlgorithmMLDSA44))
	assert.True(t, IsPQCAlgorithm(kmsmodels.AlgorithmMLKEM1024))
	assert.False(t, IsPQCAlgorithm(kmsmodels.AlgorithmED25519))
}

func TestNewPublicJWK_ShapesPerKeyType(t *testing.T) {
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	edPub, _, err := ed25519.GenerateKey(rand.Reader)
	require.NoError(t, err)

	cases := []struct {
		pub       any
		algorithm string
		want      string
	}{
		{&rsaKey.PublicKey, kmsmodels.AlgorithmRSA2048, `"kty":"RSA","use":"sig","kid":"k","n":`},
		{&ecKey.PublicKey, kmsmodels.AlgorithmECCNISTP256, `"kty":"EC","use":"sig","kid":"k","alg":"ES256","crv":"P-256","x":`},
		{edPub, kmsmodels.AlgorithmED25519, `"kty":"OKP","use":"sig","kid":"k","alg":"EdDSA","crv":"Ed25519","x":`},
	}
	for _, tc := range cases {
		der, err := x509.MarshalPKIXPublicKey(tc.pub)
		require.NoError(t, err)
		jwk, err := NewPublicJWK(der, tc.algorithm, "k")
		require.NoError(t, err)
		raw, err := json.Marshal(jwk)
		require.NoError(t, err)
		assert.Contains(t, string(raw), tc.want)
	}
	_, err = NewPublicJWK([]byte("not a key"), kmsmodels.AlgorithmRSA2048, "k")
	require.Error(t, err)
}
