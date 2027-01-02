package service_test

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
)

func (e *env) signingSigner(t *testing.T, key crypto.Signer) models.Record {
	t.Helper()
	rec := e.seed(models.StatusActive, true)
	e.seedMaterial(rec, models.KeySourceInfisical, newKeyFixture(t, key))
	return rec
}

func (e *env) operations(t *testing.T, signerID uuid.UUID) []models.Operation {
	t.Helper()
	ops, err := e.store.ListOperations(context.Background(), signerID, &store.OperationQuery{Limit: 100})
	require.NoError(t, err)
	return ops
}

func TestSign(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	e := newEnv(t, models.RoleOperator)
	rec := e.signingSigner(t, key)
	data := []byte("hello")
	command := "signtool sign /p hunter2 app.exe"

	got, err := e.svc.Sign(context.Background(), e.actor, rec.ID, &models.SigningInput{
		Data: data, SigningAlgorithm: "RSASSA_PKCS1_V1_5_SHA_256", SourceIP: "10.0.0.1",
		ClientMetadata: &models.ClientMetadata{Command: &command},
	})
	require.NoError(t, err)
	sig, err := base64.StdEncoding.DecodeString(got.Signature)
	require.NoError(t, err)
	digest := sha256.Sum256(data)
	require.NoError(t, rsa.VerifyPKCS1v15(&key.PublicKey, crypto.SHA256, digest[:], sig))

	ops := e.operations(t, rec.ID)
	require.Len(t, ops, 1)
	require.Equal(t, models.OperationSuccess, ops[0].Status)
	var meta map[string]string
	require.NoError(t, json.Unmarshal(ops[0].ClientMetadata, &meta))
	require.Equal(t, map[string]string{"command": "signtool sign /p *** app.exe", "sourceIp": "10.0.0.1"}, meta)
	require.Equal(t, now, *e.current(t, rec.ID).LastSignedAt)
}

func TestSignDigestWithECKey(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	e := newEnv(t, models.RoleAdmin)
	rec := e.signingSigner(t, key)
	digest := sha256.Sum256([]byte("payload"))

	got, err := e.svc.Sign(context.Background(), e.actor, rec.ID, &models.SigningInput{Data: digest[:], SigningAlgorithm: "ECDSA_SHA_256", IsDigest: true})
	require.NoError(t, err)
	sig, err := base64.StdEncoding.DecodeString(got.Signature)
	require.NoError(t, err)
	require.True(t, ecdsa.VerifyASN1(&key.PublicKey, digest[:], sig))
}

func TestSignRejections(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	valid := func() *models.SigningInput {
		return &models.SigningInput{Data: []byte("x"), SigningAlgorithm: "RSASSA_PSS_SHA_256"}
	}
	cases := []struct {
		name    string
		role    models.Role
		prepare func(e *env, rec *models.Record)
		input   func() *models.SigningInput
		status  int
		message string
	}{
		{name: "auditor may not sign", role: models.RoleAuditor, input: valid, status: http.StatusForbidden},
		{name: "disabled signer", role: models.RoleAdmin, prepare: func(e *env, rec *models.Record) {
			rec.Status = models.StatusDisabled
			e.store.SeedSigner(*rec)
		}, input: valid, status: http.StatusBadRequest, message: "Signer 'release-signer' is not active (status: disabled)"},
		{name: "expired certificate", role: models.RoleAdmin, prepare: func(e *env, rec *models.Record) {
			e.store.SeedCertificate(rec.ID, models.CertificateDetail{CertificateSummary: models.CertificateSummary{Status: ptr("active"), NotAfter: ptr(now.Add(-time.Minute))}})
		}, input: valid, status: http.StatusBadRequest, message: "Certificate for signer 'release-signer' has expired"},
		{name: "data too large", role: models.RoleAdmin, input: func() *models.SigningInput {
			return &models.SigningInput{Data: make([]byte, 129), SigningAlgorithm: "RSASSA_PSS_SHA_256"}
		}, status: http.StatusBadRequest, message: "Data exceeds maximum size of 128 bytes"},
		{name: "algorithm of the other key family", role: models.RoleAdmin, input: func() *models.SigningInput {
			return &models.SigningInput{Data: []byte("x"), SigningAlgorithm: "ECDSA_SHA_256"}
		}, status: http.StatusBadRequest, message: "RSA key cannot be used with signing algorithm ECDSA_SHA_256"},
		{name: "approval policy is not ported", role: models.RoleAdmin, prepare: func(e *env, rec *models.Record) {
			policyID := uuid.New()
			rec.ApprovalPolicyID = &policyID
			e.store.SeedSigner(*rec)
			e.store.SeedApprovalPolicySteps(policyID, 1)
		}, input: valid, status: http.StatusNotImplemented},
		{name: "hsm signing is not ported", role: models.RoleAdmin, prepare: func(e *env, rec *models.Record) {
			e.store.SeedCertificateMaterial(models.CertificateMaterial{CertificateID: *rec.CertificateID, KeySource: models.KeySourceHSM, KeyAlgorithm: ptr("RSA_2048")})
		}, input: valid, status: http.StatusNotImplemented},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t, tc.role)
			rec := e.signingSigner(t, key)
			if tc.prepare != nil {
				tc.prepare(e, &rec)
			}
			_, err := e.svc.Sign(context.Background(), e.actor, rec.ID, tc.input())
			requireErr(t, err, tc.status, tc.message)
			require.Empty(t, e.operations(t, rec.ID))
			require.Nil(t, e.current(t, rec.ID).LastSignedAt)
		})
	}
}

func TestRedactCommandCredentials(t *testing.T) {
	cases := map[string]string{
		"custom-signer --api-token hunter2 --in app.exe": "custom-signer --api-token hunter2 --in app.exe",
		"jarsigner -storepass hunter2 app.jar":           "jarsigner -storepass *** app.jar",
		"jarsigner -keypass=hunter2 app.jar":             "jarsigner -keypass=*** app.jar",
		"signtool sign /p hunter2 app.exe":               "signtool sign /p *** app.exe",
		"msbuild /p:Password=hunter2 a.sln":              "msbuild /p:Password=*** a.sln",
		"gradle -Psigning.password=hunter2":              "gradle -Psigning.password=***",
		"java -Dsigning.keyPassword=hunter2 -jar x.jar":  "java -Dsigning.keyPassword=*** -jar x.jar",
		"make sign PASSWORD=hunter2":                     "make sign PASSWORD=***",
		"tool --db-passwd=hunter2":                       "tool --db-passwd=***",
		"tool -pass:hunter2":                             "tool -pass:***",
		"tool --cert-password hunter2":                   "tool --cert-password ***",
		"tool --cert-password=hunter2":                   "tool --cert-password=***",
		"openssl -passin pass:hunter2":                   "openssl -passin ***",
		`jarsigner -storepass "two words" app.jar`:       "jarsigner -storepass *** app.jar",
		"signtool sign /p /f cert.pfx":                   "signtool sign /p /f cert.pfx",
		"jarsigner -storepass *** app.jar":               "jarsigner -storepass *** app.jar",
	}
	for in, want := range cases {
		require.Equal(t, want, models.RedactCommandCredentials(in), in)
		require.Equal(t, want, models.RedactCommandCredentials(want), "idempotent: "+in)
	}
}
