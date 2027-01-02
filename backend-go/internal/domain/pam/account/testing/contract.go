package accounttest

import (
	"encoding/json"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
	"github.com/infisical/api/internal/domain/pam/account/store"
	"github.com/infisical/api/internal/domain/pam/accounttype"
)

// TemplateRef is a template a contract test attaches accounts to.
type TemplateRef struct {
	ProjectID string
	ID        uuid.UUID
	Type      accounttype.Type
	Name      string
}

// NewAccount builds a valid account for tests.
func NewAccount(t *testing.T, tpl TemplateRef, name string) *models.Account {
	t.Helper()
	a, err := models.New(&models.NewInput{
		ProjectID: tpl.ProjectID, TemplateID: tpl.ID, Name: name,
		EncryptedConnectionDetails: []byte("conn"), EncryptedCredentials: []byte("creds"),
		SettingsOverrides: json.RawMessage(`{"recordingEnabled":true}`), CredentialConfigured: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	return a
}

// RunStoreContract is the behavior every store.Store must have. newTemplate returns a template of the
// given type in a fresh PAM project.
func RunStoreContract(t *testing.T, s store.Store, newTemplate func(t *testing.T, typ accounttype.Type) TemplateRef) {
	t.Helper()
	ctx := t.Context()

	t.Run("create then find detail", func(t *testing.T) {
		tpl := newTemplate(t, accounttype.Postgres)
		created, err := s.Create(ctx, NewAccount(t, tpl, "app-db"))
		if err != nil {
			t.Fatal(err)
		}
		d, err := s.FindDetail(ctx, created.ID())
		if err != nil || d == nil {
			t.Fatalf("FindDetail: %v %v", d, err)
		}
		r := d.Account.Record()
		if r.Name != "app-db" || r.ProjectID != tpl.ProjectID || !r.CredentialConfigured ||
			string(r.EncryptedCredentials) != "creds" || string(r.EncryptedConnectionDetails) != "conn" {
			t.Fatalf("record = %+v", r)
		}
		if d.Template.Type != accounttype.Postgres || d.Template.Name != tpl.Name || d.FolderName != nil || d.IsStale {
			t.Fatalf("detail = %+v", d)
		}
		var overrides map[string]any
		if err := json.Unmarshal(r.SettingsOverrides, &overrides); err != nil || overrides["recordingEnabled"] != true {
			t.Fatalf("overrides = %s", r.SettingsOverrides)
		}
		if r.CreatedAt.IsZero() || r.UpdatedAt.IsZero() {
			t.Fatal("timestamps not set")
		}
	})

	t.Run("missing account is nil, nil", func(t *testing.T) {
		d, err := s.FindDetail(ctx, uuid.New())
		if err != nil || d != nil {
			t.Fatalf("got %v %v", d, err)
		}
	})

	t.Run("delete removes the account", func(t *testing.T) {
		tpl := newTemplate(t, accounttype.SSH)
		created, err := s.Create(ctx, NewAccount(t, tpl, "to-delete"))
		if err != nil {
			t.Fatal(err)
		}
		live, err := s.HasLiveAccess(ctx, created.ID())
		if err != nil || live {
			t.Fatalf("HasLiveAccess = %v %v", live, err)
		}
		deps, err := s.ListRotationDependents(ctx, created.ID())
		if err != nil || len(deps) != 0 {
			t.Fatalf("ListRotationDependents = %v %v", deps, err)
		}
		names, err := s.ListDiscoverySourceNames(ctx, created.ID())
		if err != nil || len(names) != 0 {
			t.Fatalf("ListDiscoverySourceNames = %v %v", names, err)
		}
		if err := s.Delete(ctx, created.ID()); err != nil {
			t.Fatal(err)
		}
		if d, err := s.FindDetail(ctx, created.ID()); err != nil || d != nil {
			t.Fatalf("after delete got %v %v", d, err)
		}
	})

	t.Run("set internal metadata", func(t *testing.T) {
		tpl := newTemplate(t, accounttype.SSH)
		created, err := s.Create(ctx, NewAccount(t, tpl, "with-ca"))
		if err != nil {
			t.Fatal(err)
		}
		if err := s.SetInternalMetadata(ctx, created.ID(), []byte("ca-blob")); err != nil {
			t.Fatal(err)
		}
		d, err := s.FindDetail(ctx, created.ID())
		if err != nil || d == nil || string(d.Account.EncryptedInternalMetadata()) != "ca-blob" {
			t.Fatalf("after set got %v %v", d, err)
		}
	})

	t.Run("discovery lookups find nothing for an unknown fingerprint or project", func(t *testing.T) {
		accounts, err := s.ListByDiscoveryFingerprint(ctx, "no-such-project", "no-such-fingerprint")
		if err != nil || len(accounts) != 0 {
			t.Fatalf("ListByDiscoveryFingerprint = %v %v", accounts, err)
		}
		creds, err := s.ListDiscoveryCredentials(ctx, "no-such-project")
		if err != nil || len(creds) != 0 {
			t.Fatalf("ListDiscoveryCredentials = %v %v", creds, err)
		}
	})
}
