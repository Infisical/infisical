//go:build integration

package server

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"io"
	"log/slog"
	"math/big"
	"strings"
	"testing"

	"github.com/google/uuid"

	cmekservice "github.com/infisical/api/internal/domain/kms/cmek/service"
	cmektest "github.com/infisical/api/internal/domain/kms/cmek/testing"
	oidcissuerservice "github.com/infisical/api/internal/domain/kms/oidcissuer/service"
	oidcissuertest "github.com/infisical/api/internal/domain/kms/oidcissuer/testing"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// testInstanceEncryptionKey is shared by every test in the process because pgtest shares one
// database, whose root key only the key that first wrapped it can unwrap.
var testInstanceEncryptionKey = hex.EncodeToString([]byte(rand.Text())[:16])

// kmsCoreWiring boots KMS Core on a fresh database, so the CMEK and OIDC issuer adapters run
// against the real key tables.
func kmsCoreWiring(t *testing.T) (*Wiring, pg.DB) {
	t.Helper()
	db := pgtest.New(t)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	stores := kmsservice.NewPostgresStores(pgtx.PoolConn(db))
	runner := pgtx.NewRunner(db, kmsservice.NewPostgresStores)
	loaded, err := kmsservice.NewRootKeyLoader(logger, &kmsservice.RootKeyLoaderDeps{
		Tx: runner, Stores: stores, Env: kmsservice.RootKeyEnv{Keys: kmsmodels.EncryptionKeyEnv{EncryptionKey: testInstanceEncryptionKey}},
	}).Load(t.Context())
	if err != nil {
		t.Fatalf("load root key: %v", err)
	}
	w := &Wiring{Logger: logger, shared: map[string]any{}}
	Provide(w, KmsCoreKeys, kmsservice.NewKmsKeys(logger, &kmsservice.KmsKeyDeps{Tx: runner, Stores: stores, RootKey: loaded.RootKey}))
	return w, db
}

func countKmsKeys(t *testing.T, db pg.DB, orgID string) int {
	t.Helper()
	var n int
	if err := db.Primary().QueryRow(t.Context(), `SELECT count(*) FROM kms_keys WHERE "orgId" = $1`, orgID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func wantAPIError(t *testing.T, err error, status int, message string) {
	t.Helper()
	apiErr, ok := err.(*errutil.Error)
	if !ok || apiErr.Status != status || !strings.Contains(apiErr.Message, message) {
		t.Fatalf("got %v, want %d %q", err, status, message)
	}
}

func TestCmekOnKmsCore(t *testing.T) {
	w, db := kmsCoreWiring(t)
	ctx := t.Context()
	projectID := pgtest.NewProject(t, db)
	var orgID string
	if err := db.Primary().QueryRow(ctx, `SELECT "orgId"::text FROM projects WHERE id = $1`, projectID).Scan(&orgID); err != nil {
		t.Fatal(err)
	}
	keys := cmekKeys{w}
	svc := cmekservice.New(ctx, w.Logger, &cmekservice.Deps{
		Reader: keys, Writer: keys, Crypto: keys,
		Permission: &cmektest.FakePermission{ByProject: map[string]cmektest.Actions{projectID: cmektest.AllActions}},
		Plan:       cmektest.FakePlan{}, JWKSCache: cmektest.NewFakeCache(),
		JWKSCacheKey: keystore.PrefixCmekPublicJwks, JWKSCacheTTL: keystore.TTLCmekPublicJwks,
	})
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.MustParse(orgID)}

	aes, err := svc.Create(ctx, actor, cmekservice.CreateInput{
		ProjectID: projectID, Name: "payments", KeyUsage: kmsmodels.KeyUsageEncryptDecrypt, Algorithm: kmsmodels.AlgorithmAES256GCM,
	})
	if err != nil {
		t.Fatal(err)
	}
	ciphertext, _, err := svc.Encrypt(ctx, actor, aes.ID, []byte("hello"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Rotate(ctx, actor, aes.ID); err != nil {
		t.Fatal(err)
	}
	if plaintext, _, err := svc.Decrypt(ctx, actor, aes.ID, ciphertext); err != nil || string(plaintext) != "hello" {
		t.Fatalf("decrypt after rotation: %q, %v", plaintext, err)
	}

	signing, err := svc.Create(ctx, actor, cmekservice.CreateInput{
		ProjectID: projectID, Name: "signer", KeyUsage: kmsmodels.KeyUsageSignVerify, Algorithm: kmsmodels.AlgorithmRSA4096,
	})
	if err != nil {
		t.Fatal(err)
	}
	signature, _, err := svc.Sign(ctx, actor, signing.ID, []byte("payload"), kmsmodels.SigningRSASSAPSSSHA256, false)
	if err != nil {
		t.Fatal(err)
	}
	if valid, _, err := svc.Verify(ctx, actor, signing.ID, []byte("payload"), signature, kmsmodels.SigningRSASSAPSSSHA256, false); err != nil || !valid {
		t.Fatalf("verify: %v, %v", valid, err)
	}

	before := countKmsKeys(t, db, orgID)
	_, err = svc.Create(ctx, actor, cmekservice.CreateInput{
		ProjectID: projectID, Name: "payments", KeyUsage: kmsmodels.KeyUsageEncryptDecrypt, Algorithm: kmsmodels.AlgorithmAES256GCM,
	})
	wantAPIError(t, err, 400, `A KMS key with the name "payments" already exists for the project with ID "`+projectID+`"`)
	_, err = svc.Update(ctx, actor, signing.ID, cmekservice.KeyChanges{Name: ptr("payments")})
	wantAPIError(t, err, 400, `already exists`)
	if countKmsKeys(t, db, orgID) != before {
		t.Fatal("a refused create must insert no key")
	}
	if renamed, err := svc.Get(ctx, actor, signing.ID); err != nil || renamed.Name != "signer" {
		t.Fatalf("a refused rename must keep the name: %+v, %v", renamed, err)
	}

	if _, err := svc.Delete(ctx, actor, aes.ID); err != nil {
		t.Fatal(err)
	}
	_, err = svc.Get(ctx, actor, aes.ID)
	wantAPIError(t, err, 404, aes.ID.String())
}

func ptr[T any](v T) *T { return &v }

func TestOidcIssuerOnKmsCore(t *testing.T) {
	w, db := kmsCoreWiring(t)
	ctx := t.Context()
	orgID := uuid.MustParse(pgtest.NewOrg(t, db))
	audit := &oidcissuertest.FakeAudit{}
	svc := oidcissuerservice.New(ctx, w.Logger, &oidcissuerservice.Deps{
		Keys: oidcIssuerKeys{w}, Cache: cmektest.NewFakeCache(), Locks: &oidcissuertest.FakeLocks{}, Audit: audit,
		SiteURL: "https://app.example.com",
	})

	token, err := svc.SignToken(ctx, oidcissuerservice.SignTokenInput{
		Connection: oidcissuerservice.Connection{ID: uuid.NewString(), Name: "aws", OrgID: orgID},
		Audience:   "sts.amazonaws.com",
	})
	if err != nil {
		t.Fatal(err)
	}
	jwks, err := svc.JWKS(ctx, orgID)
	if err != nil || len(jwks.Keys) == 0 {
		t.Fatalf("jwks: %+v, %v", jwks, err)
	}
	if reserved := countKmsKeys(t, db, orgID.String()); reserved != len(jwks.Keys) {
		t.Fatalf("the issuer published %d keys but KMS Core holds %d", len(jwks.Keys), reserved)
	}

	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		t.Fatalf("token %q", token)
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	verified := false
	for _, jwk := range jwks.Keys {
		n, _ := base64.RawURLEncoding.DecodeString(jwk.N)
		e, _ := base64.RawURLEncoding.DecodeString(jwk.E)
		public := &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(new(big.Int).SetBytes(e).Int64())}
		if rsa.VerifyPKCS1v15(public, crypto.SHA256, digest[:], signature) == nil {
			verified = true
		}
	}
	if !verified || len(audit.Issued) != 1 {
		t.Fatalf("token must verify against a published key and be audited once (audited %d)", len(audit.Issued))
	}
}
