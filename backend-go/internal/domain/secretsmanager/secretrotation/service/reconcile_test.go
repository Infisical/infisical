package service_test

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
)

func seedLocalAccount(t *testing.T, f *fakes, rotationMethod string, status models.Status) *models.Rotation {
	t.Helper()
	mapping, err := models.ParseSecretsMapping([]byte(`{"username":"UNIX_USER","password":"UNIX_PASSWORD"}`))
	if err != nil {
		t.Fatal(err)
	}
	r, err := f.store.Create(t.Context(), models.Restore(models.Record{
		ID: uuid.New(), Name: "unix", Type: models.TypeUnixLinuxLocalAccount,
		Parameters:     json.RawMessage(`{"username":"alice","rotationMethod":"` + rotationMethod + `"}`),
		SecretsMapping: mapping, ActiveIndex: 1,
		EncryptedGeneratedCredentials: []byte(`[{"username":"alice","password":"old0"},{"username":"alice","password":"old1"}]`),
		IsAutoRotationEnabled:         true, RotationInterval: 30, Status: status, LastRotatedAt: now.Add(-48 * time.Hour), LastRotationAttemptedAt: now,
		Location:   models.Location{ProjectID: projectID, EnvSlug: "dev", FolderID: folderID, FolderPath: "/"},
		Connection: models.Connection{ID: uuid.New(), Name: "ssh", App: "ssh", OrgID: actor.OrgID},
	}))
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestReconcile_ResetsActivePasswordInPlace(t *testing.T) {
	svc, f := newService(t)
	r := seedLocalAccount(t, f, "login-as-target", models.StatusFailed)

	res, err := svc.ReconcileLocalAccount(t.Context(), actor, models.TypeUnixLinuxLocalAccount, r.ID())
	if err != nil {
		t.Fatal(err)
	}

	if !res.Reconciled || res.Message != "Unix/Linux Local Account rotation credentials reconciled successfully" {
		t.Fatalf("unexpected result %+v", res)
	}
	saved := f.store.Snapshot()[r.ID()]
	if saved.ActiveIndex != 1 || saved.Status != models.StatusSuccess || !saved.LastRotatedAt.Equal(now) {
		t.Fatalf("want active index kept, status success and lastRotatedAt now, got %+v", saved)
	}
	if got := string(saved.EncryptedGeneratedCredentials); got != `[{"username":"alice","password":"old0"},{"username":"user1","password":"pw1"}]` {
		t.Fatalf("want the active credential replaced, got %s", got)
	}
	if got := f.secrets.values[folderID]; !reflect.DeepEqual(got, map[string]string{"UNIX_PASSWORD": "sealed:pw1"}) {
		t.Fatalf("want only the password secret written, got %v", got)
	}
	if !reflect.DeepEqual(f.statusChanges, []string{"unix-linux-local-account healthy"}) {
		t.Fatalf("want a recovery metric, got %v", f.statusChanges)
	}
}

func TestReconcile_RefusesLoginAsRootAndChangesNothing(t *testing.T) {
	svc, f := newService(t)
	r := seedLocalAccount(t, f, "login-as-root", models.StatusSuccess)
	before := f.store.Snapshot()

	_, err := svc.ReconcileLocalAccount(t.Context(), actor, models.TypeUnixLinuxLocalAccount, r.ID())

	if statusOf(err) != 400 || !strings.Contains(err.Error(), "only supported for login-as-target mode") {
		t.Fatalf("want the login-as-target 400, got %v", err)
	}
	if !reflect.DeepEqual(before, f.store.Snapshot()) || len(f.secrets.values) != 0 || f.providers.issued != 0 {
		t.Fatal("a refused reconcile changed state")
	}
}

func TestReconcile_RefusesOtherTypesAndMissingRotations(t *testing.T) {
	svc, f := newService(t)
	r := seed(t, f, now)

	_, err := svc.ReconcileLocalAccount(t.Context(), actor, models.TypeUnixLinuxLocalAccount, r.ID())
	if statusOf(err) != 400 || !strings.Contains(err.Error(), "Reconcile operation is only supported for Unix/Linux Local Account") {
		t.Fatalf("want the type 400, got %v", err)
	}

	id := uuid.New()
	_, err = svc.ReconcileLocalAccount(t.Context(), actor, models.TypeUnixLinuxLocalAccount, id)
	if statusOf(err) != 404 || err.Error() != `Could not find Secret Rotation with ID "`+id.String()+`"` {
		t.Fatalf("want the 404, got %v", err)
	}
}

func TestRotateSecrets_RecordsOutcome(t *testing.T) {
	svc, f := newService(t)
	r := seed(t, f, now)

	if _, err := svc.RotateSecrets(t.Context(), actor, models.TypePostgresCredentials, r.ID()); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(f.outcomes, []string{"postgres-credentials success=true exhausted=true"}) {
		t.Fatalf("unexpected outcome metrics %v", f.outcomes)
	}
}
