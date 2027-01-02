package service_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmip/models"
	"github.com/infisical/api/internal/domain/kms/kmip/service"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/auth"
)

func (h *harness) session(client *models.Client) service.Session {
	return service.Session{ProjectID: h.projectID, ClientID: client.ID}
}

func (h *harness) key(key kmsmodels.KmsKeyDetails) *kmsmodels.KmsKeyDetails {
	key.ProjectID = &h.projectID
	key.OrgID = h.actor.OrgID
	return h.keys.Add(&key)
}

func TestOperationsNeedProxyAccessAndClientPermission(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	none := h.session(h.client(t))
	key := h.key(kmsmodels.KmsKeyDetails{Name: "k", IsDisabled: true})
	keysBefore := len(h.keys.Keys)

	calls := map[string]func(session service.Session) error{
		"create": func(s service.Session) error { _, err := h.svc.KmipCreate(ctx, h.actor, s, "aes-256-gcm"); return err },
		"get":    func(s service.Session) error { _, err := h.svc.KmipGet(ctx, h.actor, s, key.ID); return err },
		"get attributes": func(s service.Session) error {
			_, err := h.svc.KmipGetAttributes(ctx, h.actor, s, key.ID)
			return err
		},
		"destroy":  func(s service.Session) error { _, err := h.svc.KmipDestroy(ctx, h.actor, s, key.ID); return err },
		"activate": func(s service.Session) error { _, err := h.svc.KmipActivate(ctx, h.actor, s, key.ID); return err },
		"revoke":   func(s service.Session) error { _, err := h.svc.KmipRevoke(ctx, h.actor, s, key.ID); return err },
		"locate":   func(s service.Session) error { _, err := h.svc.KmipLocate(ctx, h.actor, s); return err },
		"register": func(s service.Session) error {
			_, err := h.svc.KmipRegister(ctx, h.actor, s, service.RegisterInput{Key: "a2V5", Name: "n", Algorithm: "aes-256-gcm"})
			return err
		},
	}
	for label, call := range calls {
		wantErr(t, call(none), 403, "Client does not have sufficient permission to perform KMIP "+label)
		// A client deleted since the session began has no permissions left.
		wantErr(t, call(service.Session{ProjectID: h.projectID, ClientID: uuid.New()}), 403, "Client does not have sufficient permission to perform KMIP "+label)
	}
	all := h.session(h.client(t, models.Permissions...))
	h.permission.NoProxy = true
	for label, call := range calls {
		if err := call(all); err == nil || err.Error() == "" {
			t.Fatalf("%s must need the organization's KMIP proxy permission", label)
		}
	}
	if len(h.keys.Keys) != keysBefore || len(h.metrics.Recorded) != 0 {
		t.Fatal("refused operations must change no key and record no metric")
	}

	// A KMIP server's access token needs no organization permission.
	server := &auth.Identity{Actor: auth.ActorTypeKmipServer, ActorID: uuid.New(), OrgID: h.actor.OrgID}
	if _, err := h.svc.KmipLocate(ctx, server, all); err != nil {
		t.Fatal(err)
	}
}

func TestKmipLifecycle(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	session := h.session(h.client(t, models.Permissions...))

	created, err := h.svc.KmipCreate(ctx, h.actor, session, "aes-256-gcm")
	if err != nil || created.OrgID != h.actor.OrgID || *created.ProjectID != h.projectID || created.EncryptionAlgorithm != "aes-256-gcm" {
		t.Fatalf("create: %+v %v", created, err)
	}
	got, err := h.svc.KmipGet(ctx, h.actor, session, created.ID)
	if err != nil || got.Value != "bWF0ZXJpYWw=" || !got.IsActive || got.Algorithm != "aes-256-gcm" {
		t.Fatalf("get: %+v %v", got, err)
	}
	if attrs, err := h.svc.KmipGetAttributes(ctx, h.actor, session, created.ID); err != nil || attrs.Value != "" || attrs.ID != created.ID {
		t.Fatalf("get attributes: %+v %v", attrs, err)
	}
	if active, err := h.svc.KmipActivate(ctx, h.actor, session, created.ID); err != nil || !active.IsActive {
		t.Fatalf("activate: %+v %v", active, err)
	}

	_, err = h.svc.KmipDestroy(ctx, h.actor, session, created.ID)
	wantErr(t, err, 400, "Cannot destroy active keys")
	if revoked, err := h.svc.KmipRevoke(ctx, h.actor, session, created.ID); err != nil || revoked.IsActive {
		t.Fatalf("revoke: %+v %v", revoked, err)
	}
	_, err = h.svc.KmipActivate(ctx, h.actor, session, created.ID)
	wantErr(t, err, 400, "Key with ID "+created.ID.String()+" is revoked and cannot be activated again")

	h.keys.Keys[created.ID].HasDeleteProtection = true
	_, err = h.svc.KmipDestroy(ctx, h.actor, session, created.ID)
	wantErr(t, err, 400, "Key with ID "+created.ID.String()+" has delete protection enabled. Disable delete protection on the key before destroying it.")
	if _, kept := h.keys.Keys[created.ID]; !kept {
		t.Fatal("a protected key must survive destroy")
	}
	h.keys.Keys[created.ID].HasDeleteProtection = false
	if destroyed, err := h.svc.KmipDestroy(ctx, h.actor, session, created.ID); err != nil || destroyed.ID != created.ID {
		t.Fatalf("destroy: %v", err)
	}
	_, err = h.svc.KmipGet(ctx, h.actor, session, created.ID)
	wantErr(t, err, 404, "Key with ID "+created.ID.String()+" not found")

	var recorded []service.OperationType
	for _, metric := range h.metrics.Recorded {
		if metric.OrgID != h.actor.OrgID || metric.ProjectID != h.projectID || metric.ClientID != session.ClientID || metric.ObjectID != created.ID.String() {
			t.Fatalf("metric: %+v", metric)
		}
		recorded = append(recorded, metric.Type)
	}
	want := []service.OperationType{service.OperationCreate, service.OperationGet, service.OperationGetAttributes,
		service.OperationActivate, service.OperationRevoke, service.OperationDestroy}
	if len(recorded) != len(want) {
		t.Fatalf("metrics: %v", recorded)
	}
	for i := range want {
		if recorded[i] != want[i] {
			t.Fatalf("metrics: %v", recorded)
		}
	}
}

func TestKmipRefusesReservedExternalAndForeignKeys(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	session := h.session(h.client(t, models.Permissions...))
	reserved := h.key(kmsmodels.KmsKeyDetails{Name: "reserved", IsReserved: true, IsDisabled: true})
	external := h.key(kmsmodels.KmsKeyDetails{Name: "external", IsExternal: true, IsDisabled: true})
	otherProject := "other"
	foreign := h.keys.Add(&kmsmodels.KmsKeyDetails{Name: "foreign", ProjectID: &otherProject})

	_, err := h.svc.KmipGet(ctx, h.actor, session, reserved.ID)
	wantErr(t, err, 400, "Cannot get reserved keys")
	_, err = h.svc.KmipGetAttributes(ctx, h.actor, session, external.ID)
	wantErr(t, err, 400, "Cannot get external keys")
	_, err = h.svc.KmipDestroy(ctx, h.actor, session, reserved.ID)
	wantErr(t, err, 400, "Cannot destroy reserved keys")
	_, err = h.svc.KmipDestroy(ctx, h.actor, session, external.ID)
	wantErr(t, err, 400, "Cannot destroy external keys")
	_, err = h.svc.KmipRevoke(ctx, h.actor, session, reserved.ID)
	wantErr(t, err, 400, "Cannot revoke reserved keys")
	_, err = h.svc.KmipRevoke(ctx, h.actor, session, external.ID)
	wantErr(t, err, 400, "Cannot revoke external keys")
	_, err = h.svc.KmipGet(ctx, h.actor, session, foreign.ID)
	wantErr(t, err, 404, "Key with ID "+foreign.ID.String()+" not found")
	if len(h.keys.Keys) != 3 {
		t.Fatal("refused operations must delete nothing")
	}

	visible := h.key(kmsmodels.KmsKeyDetails{Name: "visible", KmipMetadata: []byte(`{"a":1}`)})
	objects, err := h.svc.KmipLocate(ctx, h.actor, session)
	if err != nil || len(objects) != 1 || objects[0].ID != visible.ID || string(objects[0].KmipMetadata) != `{"a":1}` {
		t.Fatalf("locate lists only the project's customer-managed internal keys: %+v %v", objects, err)
	}
}

func TestKmipRegister(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	session := h.session(h.client(t, models.PermissionRegister))
	in := service.RegisterInput{Key: "a2V5", Name: "My Key", Algorithm: "aes-256-gcm", KmipMetadata: []byte(`{"x":"y"}`)}

	registered, err := h.svc.KmipRegister(ctx, h.actor, session, in)
	if err != nil || registered.Name != "My Key" || string(registered.KmipMetadata) != `{"x":"y"}` || *registered.ProjectID != h.projectID {
		t.Fatalf("register: %+v %v", registered, err)
	}
	h.keys.NameTaken = true
	_, err = h.svc.KmipRegister(ctx, h.actor, session, in)
	wantErr(t, err, 400, `A key with the name "my-key" already exists in this project`)
	if len(h.keys.Keys) != 1 {
		t.Fatal("a refused register must import nothing")
	}
}
