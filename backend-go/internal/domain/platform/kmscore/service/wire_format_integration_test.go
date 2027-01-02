//go:build integration

package service

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// wireFormatFixture is rows and ciphertext the TypeScript backend wrote
// (backend/scripts/generate-kms-fixtures.ts). The Go backend runs on the same
// database, so it must read every one of them.
type wireFormatFixture struct {
	Env struct {
		EncryptionKey string `json:"ENCRYPTION_KEY"`
	} `json:"env"`
	Rows struct {
		KmsRootConfig           []map[string]any `json:"kmsRootConfig"`
		KmsLegacyEncryptionKeys []map[string]any `json:"kmsLegacyEncryptionKeys"`
		KmsKekHistory           []map[string]any `json:"kmsKekHistory"`
		KmsKeys                 []map[string]any `json:"kmsKeys"`
		InternalKms             []map[string]any `json:"internalKms"`
		InternalKmsKeyVersions  []map[string]any `json:"internalKmsKeyVersions"`
		Organization            struct {
			ID                  string `json:"id"`
			KmsDefaultKeyID     string `json:"kmsDefaultKeyId"`
			KmsEncryptedDataKey string `json:"kmsEncryptedDataKey"`
		} `json:"organization"`
		Project struct {
			ID                               string `json:"id"`
			KmsSecretManagerKeyID            string `json:"kmsSecretManagerKeyId"`
			KmsSecretManagerEncryptedDataKey string `json:"kmsSecretManagerEncryptedDataKey"`
		} `json:"project"`
	} `json:"rows"`
	Vectors struct {
		OrgDataKey     vector `json:"orgDataKey"`
		ProjectDataKey struct {
			vector
			BlindIndexInput string `json:"blindIndexInput"`
			BlindIndex      string `json:"blindIndex"`
		} `json:"projectDataKey"`
		Cmek struct {
			KmsID string `json:"kmsId"`
			V01   vector `json:"v01"`
			V02   vector `json:"v02"`
		} `json:"cmek"`
		WrappedKey struct {
			Label   string `json:"label"`
			Key     string `json:"key"`
			Wrapped string `json:"wrapped"`
		} `json:"wrappedKey"`
		RootKey  vector `json:"rootKey"`
		InputKey struct {
			vector
			Key string `json:"key"`
		} `json:"inputKey"`
		Backup struct {
			SecretManager string `json:"secretManager"`
		} `json:"backup"`
		CookieSigningKey string `json:"cookieSigningKey"`
		KekLabel         string `json:"kekLabel"`
	} `json:"vectors"`
}

type vector struct {
	PlainText      string `json:"plainText"`
	CipherTextBlob string `json:"cipherTextBlob"`
}

func b64(t *testing.T, value string) []byte {
	t.Helper()
	raw, err := base64.StdEncoding.DecodeString(value)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// insertRow inserts a fixture row whose keys are the column names.
func insertRow(t *testing.T, db pg.DB, table string, row map[string]any) {
	t.Helper()
	columns := make([]string, 0, len(row))
	for column := range row {
		columns = append(columns, column)
	}
	sort.Strings(columns)
	quoted, params, args := make([]string, len(columns)), make([]string, len(columns)), make([]any, len(columns))
	for i, column := range columns {
		quoted[i], params[i] = `"`+column+`"`, "$"+string(rune('0'+i+1))
		if i >= 9 {
			params[i] = "$1" + string(rune('0'+i-9))
		}
		value := row[column]
		if encoded, ok := value.(map[string]any); ok {
			if buffer, ok := encoded["$buffer"].(string); ok {
				value = b64(t, buffer)
			} else if date, ok := encoded["$date"].(string); ok {
				parsed, err := time.Parse(time.RFC3339Nano, date)
				if err != nil {
					t.Fatal(err)
				}
				value = parsed
			}
		}
		args[i] = value
	}
	sql := `INSERT INTO ` + table + ` (` + strings.Join(quoted, ", ") + `) VALUES (` + strings.Join(params, ", ") + `)`
	if _, err := db.Primary().Exec(t.Context(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

type wireFormatInstance struct {
	fixture  *wireFormatFixture
	db       pg.DB
	rootKey  *models.RootKey
	dataKeys *DataKeys
	keys     *KmsKeys
	orgID    uuid.UUID
	project  string
}

func loadWireFormatFixture(t *testing.T) (*wireFormatFixture, pg.DB) {
	t.Helper()
	raw, err := os.ReadFile("testdata/kms-wire-format.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture wireFormatFixture
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	db := pgtest.New(t)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Primary().Exec(t.Context(), sql, args...); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	rows := fixture.Rows
	// pgtest shares one database between the tests of a package, so an earlier test's fixture is removed first.
	exec(`DELETE FROM projects WHERE "orgId" = $1`, rows.Organization.ID)
	exec(`UPDATE organizations SET "kmsDefaultKeyId" = NULL WHERE id = $1`, rows.Organization.ID)
	exec(`DELETE FROM kms_keys WHERE "orgId" = $1`, rows.Organization.ID)
	exec(`DELETE FROM organizations WHERE id = $1`, rows.Organization.ID)
	for table, tableRows := range map[string][]map[string]any{
		"kms_root_config": rows.KmsRootConfig, "kms_kek_history": rows.KmsKekHistory, "kms_legacy_encryption_keys": rows.KmsLegacyEncryptionKeys,
	} {
		exec(`DELETE FROM ` + table)
		for _, row := range tableRows {
			insertRow(t, db, table, row)
		}
	}
	exec(`INSERT INTO organizations (id, name, slug) VALUES ($1, 'fixture', 'fixture-kms-wire')`, rows.Organization.ID)
	exec(`INSERT INTO projects (id, "orgId", name, slug, type) VALUES ($1, $2, 'fixture', 'fixture-kms-wire', 'secret-manager')`, rows.Project.ID, rows.Organization.ID)
	for _, row := range rows.KmsKeys {
		insertRow(t, db, "kms_keys", row)
	}
	for _, row := range rows.InternalKms {
		insertRow(t, db, "internal_kms", row)
	}
	for _, row := range rows.InternalKmsKeyVersions {
		insertRow(t, db, "internal_kms_key_version", row)
	}
	exec(`UPDATE organizations SET "kmsDefaultKeyId" = $1, "kmsEncryptedDataKey" = $2 WHERE id = $3`,
		rows.Organization.KmsDefaultKeyID, b64(t, rows.Organization.KmsEncryptedDataKey), rows.Organization.ID)
	exec(`UPDATE projects SET "kmsSecretManagerKeyId" = $1, "kmsSecretManagerEncryptedDataKey" = $2 WHERE id = $3`,
		rows.Project.KmsSecretManagerKeyID, b64(t, rows.Project.KmsSecretManagerEncryptedDataKey), rows.Project.ID)
	return &fixture, db
}

func bootOn(t *testing.T, db pg.DB, encryptionKey string) (*LoadedRootKey, pgtx.Runner[Stores], Stores, error) {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	stores := NewPostgresStores(pgtx.PoolConn(db))
	runner := pgtx.NewRunner(db, NewPostgresStores)
	loaded, err := NewRootKeyLoader(logger, &RootKeyLoaderDeps{
		Tx: runner, Stores: stores, Env: RootKeyEnv{Keys: models.EncryptionKeyEnv{EncryptionKey: encryptionKey}},
	}).Load(t.Context())
	return loaded, runner, stores, err
}

func startOnFixture(t *testing.T) *wireFormatInstance {
	t.Helper()
	fixture, db := loadWireFormatFixture(t)
	loaded, runner, stores, err := bootOn(t, db, fixture.Env.EncryptionKey)
	if err != nil {
		t.Fatalf("boot on the fixture: %v", err)
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	return &wireFormatInstance{
		fixture: fixture, db: db, rootKey: loaded.RootKey,
		dataKeys: NewDataKeys(logger, &DataKeyDeps{Tx: runner, Stores: stores, RootKey: loaded.RootKey}),
		keys:     NewKmsKeys(logger, &KmsKeyDeps{Tx: runner, Stores: stores, RootKey: loaded.RootKey}),
		orgID:    uuid.MustParse(fixture.Rows.Organization.ID), project: fixture.Rows.Project.ID,
	}
}

func TestWireFormat_ReadsWhatTheTypeScriptBackendWrote(t *testing.T) {
	ctx := t.Context()
	in := startOnFixture(t)
	v := in.fixture.Vectors
	wantPlain := func(name string, got []byte, err error, want string) {
		t.Helper()
		if err != nil || !bytes.Equal(got, b64(t, want)) {
			t.Fatalf("%s: got %q, %v", name, got, err)
		}
	}

	org, err := in.dataKeys.OrganizationCipher(ctx, in.orgID)
	if err != nil {
		t.Fatal(err)
	}
	plain, err := org.Decrypt(b64(t, v.OrgDataKey.CipherTextBlob))
	wantPlain("org data key", plain, err, v.OrgDataKey.PlainText)

	project, err := in.dataKeys.ProjectCipher(ctx, in.project)
	if err != nil {
		t.Fatal(err)
	}
	plain, err = project.Decrypt(b64(t, v.ProjectDataKey.CipherTextBlob))
	wantPlain("project data key", plain, err, v.ProjectDataKey.PlainText)
	if index, err := project.SecretBlindIndex([]byte(v.ProjectDataKey.BlindIndexInput)); err != nil || index != v.ProjectDataKey.BlindIndex {
		t.Fatalf("secret blind index: %q %v, want %q", index, err, v.ProjectDataKey.BlindIndex)
	}

	cmek := uuid.MustParse(v.Cmek.KmsID)
	plain, err = in.keys.Decrypt(ctx, cmek, b64(t, v.Cmek.V01.CipherTextBlob))
	wantPlain("v01 blob from before the rotation", plain, err, v.Cmek.V01.PlainText)
	plain, err = in.keys.Decrypt(ctx, cmek, b64(t, v.Cmek.V02.CipherTextBlob))
	wantPlain("v02 blob from after the rotation", plain, err, v.Cmek.V02.PlainText)

	blob, err := in.keys.Encrypt(ctx, cmek, []byte("x"))
	if err != nil {
		t.Fatal(err)
	}
	if string(blob[len(blob)-3:]) != "v02" || binary.BigEndian.Uint32(blob[len(blob)-7:]) != 2 {
		t.Fatalf("a rotated key wrote trailer %x, want version 2 and v02", blob[len(blob)-7:])
	}
	if _, err := in.keys.Decrypt(ctx, cmek, bytes.Repeat([]byte{7}, 64)); err == nil {
		t.Fatal("garbage decrypted under an internal key")
	}

	unwrapped, err := in.dataKeys.UnwrapKey(ctx, in.project, v.WrappedKey.Label, b64(t, v.WrappedKey.Wrapped), 32)
	wantPlain("wrapped key", unwrapped, err, v.WrappedKey.Key)
	if other, err := in.dataKeys.UnwrapKey(ctx, in.project, "another-session|v1", b64(t, v.WrappedKey.Wrapped), 32); err != nil || other != nil {
		t.Fatalf("a wrapped key opened under another label: %x %v", other, err)
	}

	plain, err = in.rootKey.Decrypt(b64(t, v.RootKey.CipherTextBlob))
	wantPlain("root key", plain, err, v.RootKey.PlainText)
	plain, err = models.DataKeyFromBytes(b64(t, v.InputKey.Key)).Decrypt(b64(t, v.InputKey.CipherTextBlob))
	wantPlain("input key", plain, err, v.InputKey.PlainText)

	if cookieKey, err := in.rootKey.CookieSigningKey(); err != nil || cookieKey != v.CookieSigningKey {
		t.Fatalf("cookie signing key: %q %v", cookieKey, err)
	}
}

func TestWireFormat_RestoresATypeScriptBackup(t *testing.T) {
	ctx := t.Context()
	in := startOnFixture(t)
	v := in.fixture.Vectors
	projectKeyID := func() string {
		var id string
		if err := in.db.Primary().QueryRow(ctx, `SELECT "kmsSecretManagerKeyId"::text FROM projects WHERE id = $1`, in.project).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	before := projectKeyID()

	backup := v.Backup.SecretManager
	last := "0"
	if strings.HasSuffix(backup, "0") {
		last = "1"
	}
	_, err := in.dataKeys.LoadProjectKeyBackup(ctx, in.project, backup[:len(backup)-1]+last)
	if err == nil || !strings.Contains(err.Error(), "Invalid backup") {
		t.Fatalf("a backup with a tampered hash: %v", err)
	}
	if projectKeyID() != before {
		t.Fatal("a refused backup changed the project's key")
	}

	if _, err := in.dataKeys.LoadProjectKeyBackup(ctx, in.project, backup); err != nil {
		t.Fatal(err)
	}
	if projectKeyID() == before {
		t.Fatal("the restore did not move the project to a new key")
	}
	project, err := in.dataKeys.ProjectCipher(ctx, in.project)
	if err != nil {
		t.Fatal(err)
	}
	plain, err := project.Decrypt(b64(t, v.ProjectDataKey.CipherTextBlob))
	if err != nil || !bytes.Equal(plain, b64(t, v.ProjectDataKey.PlainText)) {
		t.Fatalf("after the restore: %q %v", plain, err)
	}
}

func TestWireFormat_RefusesToBootOnAnotherEncryptionKey(t *testing.T) {
	fixture, db := loadWireFormatFixture(t)
	_, _, _, err := bootOn(t, db, "0123456789abcdef0123456789abcdef")
	if err == nil || !strings.Contains(err.Error(), fixture.Vectors.KekLabel) {
		t.Fatalf("boot on another key: %v", err)
	}
}
