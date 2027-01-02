package service_test

import (
	"context"
	"encoding/json"
	"maps"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/service"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// fakeSecrets keeps a folder's shared secrets as key -> sealed value. Writes outside a transaction
// fail the test: every write must commit with the rotation.
type fakeSecrets struct {
	values     map[uuid.UUID]map[string]string
	referenced []string
	changed    []models.Location
}

func newFakeSecrets() *fakeSecrets {
	return &fakeSecrets{values: map[uuid.UUID]map[string]string{}}
}

func (s *fakeSecrets) folder(id uuid.UUID) map[string]string {
	if s.values[id] == nil {
		s.values[id] = map[string]string{}
	}
	return s.values[id]
}

func (s *fakeSecrets) Seal(_ context.Context, _ string, _ uuid.UUID, values []service.SecretValue) ([]service.SealedSecret, error) {
	out := make([]service.SealedSecret, 0, len(values))
	for _, v := range values {
		out = append(out, service.SealedSecret{Key: v.Key, EncryptedValue: []byte("sealed:" + v.Value), BlindIndex: "i", OrgBlindIndex: "o"})
	}
	return out, nil
}

func (s *fakeSecrets) ReferencedKeys(context.Context, models.Location, []string) ([]string, error) {
	return s.referenced, nil
}

func (s *fakeSecrets) ConflictingKeys(_ context.Context, _ *pgtx.Tx, folderID uuid.UUID, keys []string) ([]string, error) {
	var out []string
	for _, k := range keys {
		if _, ok := s.folder(folderID)[k]; ok {
			out = append(out, k)
		}
	}
	return out, nil
}

func (s *fakeSecrets) Insert(_ context.Context, _ *pgtx.Tx, in service.SecretsWrite) ([]uuid.UUID, error) {
	ids := make([]uuid.UUID, 0, len(in.Values))
	for _, v := range in.Values {
		s.folder(in.Location.FolderID)[v.Key] = string(v.EncryptedValue)
		ids = append(ids, uuid.New())
	}
	return ids, nil
}

func (s *fakeSecrets) UpdateValues(_ context.Context, _ *pgtx.Tx, in service.SecretsWrite) error {
	for _, v := range in.Values {
		s.folder(in.Location.FolderID)[v.Key] = string(v.EncryptedValue)
	}
	return nil
}

func (s *fakeSecrets) Rename(_ context.Context, _ *pgtx.Tx, in service.SecretsRename) error {
	folder := s.folder(in.Location.FolderID)
	renamed := map[string]string{}
	for from, to := range in.NewKeys {
		renamed[to] = folder[from]
		delete(folder, from)
	}
	maps.Copy(folder, renamed)
	return nil
}

func (s *fakeSecrets) Move(_ context.Context, _ *pgtx.Tx, in service.SecretsMove) error {
	from, to := s.folder(in.From.FolderID), s.folder(in.To.FolderID)
	for _, k := range in.Keys {
		to[k] = from[k]
		delete(from, k)
	}
	return nil
}

func (s *fakeSecrets) DeleteShared(_ context.Context, _ *pgtx.Tx, loc models.Location, keys []string) error {
	for _, k := range keys {
		delete(s.folder(loc.FolderID), k)
	}
	return nil
}

func (s *fakeSecrets) AfterChange(_ context.Context, _ uuid.UUID, loc models.Location) error {
	s.changed = append(s.changed, loc)
	return nil
}

// fakeProviders issues username/password pairs numbered by how many it has issued.
type fakeProviders struct {
	issued int
}

func (p *fakeProviders) next() json.RawMessage {
	p.issued++
	return json.RawMessage(`{"username":"user` + string(rune('0'+p.issued)) + `","password":"pw` + string(rune('0'+p.issued)) + `"}`)
}

func (p *fakeProviders) Issue(context.Context, *service.Target, json.RawMessage) (json.RawMessage, error) {
	return p.next(), nil
}

func (p *fakeProviders) Rotate(context.Context, *service.Target, json.RawMessage, json.RawMessage) (json.RawMessage, error) {
	return p.next(), nil
}

func (p *fakeProviders) Revoke(context.Context, *service.Target, []json.RawMessage) error { return nil }

func (p *fakeProviders) Check(context.Context, *service.Target, json.RawMessage) error { return nil }

func (p *fakeProviders) SecretsPayload(t *service.Target, credentials json.RawMessage) ([]service.SecretValue, error) {
	var creds map[string]string
	if err := json.Unmarshal(credentials, &creds); err != nil {
		return nil, err
	}
	var out []service.SecretValue
	for _, field := range []string{"username", "password"} {
		if key, ok := t.SecretsMapping.Key(field); ok {
			out = append(out, service.SecretValue{Key: key, Value: creds[field]})
		}
	}
	return out, nil
}

func createInput(t *testing.T, mapping string) service.CreateInput {
	t.Helper()
	m, err := models.ParseSecretsMapping([]byte(mapping))
	if err != nil {
		t.Fatal(err)
	}
	return service.CreateInput{
		Type: models.TypePostgresCredentials, Name: "new", ProjectID: projectID, Environment: "dev", SecretPath: "/",
		ConnectionID: uuid.New(), Parameters: json.RawMessage(`{"username1":"a","username2":"b"}`),
		SecretsMapping: m, RotationInterval: 30, IsAutoRotationEnabled: true,
	}
}

func TestCreate_WritesTheIssuedCredentialsToTheMappedSecrets(t *testing.T) {
	svc, f := newService(t)

	view, err := svc.Create(t.Context(), actor, createInput(t, `{"username":"DB_USER","password":"DB_PASSWORD"}`))
	if err != nil {
		t.Fatal(err)
	}

	got := f.secrets.folder(folderID)
	if got["DB_USER"] != "sealed:user1" || got["DB_PASSWORD"] != "sealed:pw1" {
		t.Fatalf("mapped secrets = %v", got)
	}
	if ids, _ := f.store.MappedSecretIDs(t.Context(), view.Rotation.ID()); len(ids) != 2 {
		t.Fatalf("want both secrets mapped to the rotation, got %v", ids)
	}
	if len(f.secrets.changed) != 1 {
		t.Fatalf("want the folder synced once, got %v", f.secrets.changed)
	}
}

func TestCreate_ExistingSecretIsBadRequestAndChangesNothing(t *testing.T) {
	svc, f := newService(t)
	f.secrets.folder(folderID)["DB_PASSWORD"] = "mine"

	_, err := svc.Create(t.Context(), actor, createInput(t, `{"username":"DB_USER","password":"DB_PASSWORD"}`))

	if statusOf(err) != 400 || !strings.Contains(err.Error(), `The following secrets already exist at the path "/": DB_PASSWORD`) {
		t.Fatalf("want the conflict 400, got %v", err)
	}
	if len(f.store.Snapshot()) != 0 || f.providers.issued != 0 || len(f.secrets.folder(folderID)) != 1 {
		t.Fatal("a rejected create changed state")
	}
}

func TestRotateSecrets_WritesTheNewCredentials(t *testing.T) {
	svc, f := newService(t)
	r := seed(t, f, now.Add(-time.Hour))
	f.secrets.folder(folderID)["DB_USER"] = "sealed:a"
	f.secrets.folder(folderID)["DB_PASSWORD"] = "sealed:p"

	rotated, err := svc.RotateSecrets(t.Context(), actor, models.TypePostgresCredentials, r.ID())
	if err != nil {
		t.Fatal(err)
	}

	got := f.secrets.folder(folderID)
	if got["DB_USER"] != "sealed:user1" || got["DB_PASSWORD"] != "sealed:pw1" {
		t.Fatalf("mapped secrets = %v", got)
	}
	if rotated.Rotation.ActiveIndex() != 1 {
		t.Fatalf("want the reissued credentials active, got index %d", rotated.Rotation.ActiveIndex())
	}
}

func TestMove_ReferencedSecretsAreNotImplementedAndNothingMoves(t *testing.T) {
	svc, f := newService(t)
	r := seed(t, f, now)
	f.secrets.folder(folderID)["DB_USER"] = "sealed:a"
	f.secrets.referenced = []string{"DB_USER"}
	before := f.store.Snapshot()[r.ID()]

	_, err := svc.Move(t.Context(), actor, service.MoveInput{
		Type: models.TypePostgresCredentials, ID: r.ID(), DestinationEnvironment: "prod", DestinationSecretPath: "/other",
	})

	if statusOf(err) != 501 {
		t.Fatalf("want 501, got %v", err)
	}
	if after := f.store.Snapshot()[r.ID()]; after.Location != before.Location || f.secrets.folder(folderID)["DB_USER"] != "sealed:a" {
		t.Fatal("a rejected move changed state")
	}
}

func TestUpdate_MappingChangeRenamesTheSecrets(t *testing.T) {
	svc, f := newService(t)
	r := seed(t, f, now)
	f.secrets.folder(folderID)["DB_USER"] = "sealed:a"
	f.secrets.folder(folderID)["DB_PASSWORD"] = "sealed:p"
	mapping, _ := models.ParseSecretsMapping([]byte(`{"username":"DB_USER","password":"DB_PASS"}`))

	if _, err := svc.Update(t.Context(), actor, service.UpdateInput{
		Type: models.TypePostgresCredentials, ID: r.ID(), Update: models.Update{SecretsMapping: mapping},
	}); err != nil {
		t.Fatal(err)
	}

	got := f.secrets.folder(folderID)
	if got["DB_PASS"] != "sealed:p" || got["DB_USER"] != "sealed:a" || len(got) != 2 {
		t.Fatalf("mapped secrets = %v", got)
	}
}
