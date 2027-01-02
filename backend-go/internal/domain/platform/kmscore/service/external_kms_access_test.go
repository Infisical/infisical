package service

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// fakeKmsPermission allows the listed actions and records what was asked.
type fakeKmsPermission struct {
	allowed map[KmsAction]bool
	asked   []string
}

func (p *fakeKmsPermission) AssertKms(_ context.Context, _ *auth.Identity, orgID uuid.UUID, action KmsAction) error {
	p.asked = append(p.asked, string(action)+":"+orgID.String())
	if !p.allowed[action] {
		return errutil.Forbidden("You are not allowed to %s on kms", action).WithName("PermissionDenied")
	}
	return nil
}

type fakePlan struct {
	externalKms bool
	limit       *int
}

func (p *fakePlan) HasExternalKms(context.Context, uuid.UUID) (bool, error) {
	return p.externalKms, nil
}
func (p *fakePlan) MaxExternalKmsPerOrg(context.Context, uuid.UUID) (*int, error) {
	return p.limit, nil
}

type accessFixture struct {
	*externalKmsFixture
	permission *fakeKmsPermission
	plan       *fakePlan
	access     *ExternalKmsAccess
	actor      *auth.Identity
}

func newAccessFixture(t *testing.T) *accessFixture {
	t.Helper()
	base := newExternalKmsFixture(t)
	f := &accessFixture{
		externalKmsFixture: base,
		permission: &fakeKmsPermission{allowed: map[KmsAction]bool{
			KmsActionRead: true, KmsActionCreate: true, KmsActionEdit: true, KmsActionDelete: true,
		}},
		plan:  &fakePlan{externalKms: true},
		actor: &auth.Identity{OrgID: base.orgID, RootOrgID: base.orgID},
	}
	f.access = NewExternalKmsAccess(&ExternalKmsAccessDeps{
		ExternalKms: base.svc, Stores: fakeStores(base.fake), Permission: f.permission, Plan: f.plan,
	})
	return f
}

func (f *accessFixture) count(t *testing.T) int {
	t.Helper()
	keys, err := f.svc.List(context.Background(), f.orgID)
	if err != nil {
		t.Fatal(err)
	}
	return len(keys)
}

func TestExternalKmsAccess_Create_ChecksPermissionThenPlanThenLimit(t *testing.T) {
	f := newAccessFixture(t)
	req := CreateExternalKmsRequest{Name: "aws-kms", Provider: awsAccessKeyInputs()}

	f.permission.allowed[KmsActionCreate] = false
	f.plan.externalKms = false
	_, err := f.access.Create(context.Background(), f.actor, req)
	wantStatus(t, err, http.StatusForbidden, "You are not allowed to create on kms")

	f.permission.allowed[KmsActionCreate] = true
	_, err = f.access.Create(context.Background(), f.actor, req)
	wantStatus(t, err, http.StatusBadRequest, "Failed to create external KMS due to plan restriction. Upgrade to the Enterprise plan.")

	f.plan.externalKms = true
	one := 1
	f.plan.limit = &one
	if _, err = f.access.Create(context.Background(), f.actor, req); err != nil {
		t.Fatal(err)
	}
	req.Name = "second"
	_, err = f.access.Create(context.Background(), f.actor, req)
	wantStatus(t, err, http.StatusBadRequest, "Your organization and its sub-organizations already have the maximum of 1 external KMS configurations. Delete external KMS configurations you no longer use before adding another.")
	if f.count(t) != 1 {
		t.Fatalf("%d external KMS stored, want 1", f.count(t))
	}
}

func TestExternalKmsAccess_Get_UnknownKeyIsNotFoundBeforeThePermissionCheck(t *testing.T) {
	f := newAccessFixture(t)
	f.permission.allowed[KmsActionRead] = false
	id := uuid.NewString()

	_, err := f.access.Get(context.Background(), f.actor, id)
	wantStatus(t, err, http.StatusNotFound, "Could not find KMS with ID '"+id+"'")
	_, err = f.access.Get(context.Background(), f.actor, "not-a-uuid")
	wantStatus(t, err, http.StatusNotFound, "Could not find KMS with ID 'not-a-uuid'")
	if len(f.permission.asked) != 0 {
		t.Fatalf("permission asked for a key that does not exist: %v", f.permission.asked)
	}
}

func TestExternalKmsAccess_ChecksThePermissionOfTheOrgThatOwnsTheKey(t *testing.T) {
	f := newAccessFixture(t)
	created := f.create(t, "aws-kms", awsAccessKeyInputs())
	outsider := &auth.Identity{OrgID: uuid.New()}
	id := created.Key.ID.String()

	if _, err := f.access.Get(context.Background(), outsider, id); err != nil {
		t.Fatal(err)
	}
	if want := "read:" + f.orgID.String(); f.permission.asked[0] != want {
		t.Fatalf("asked %v, want %s", f.permission.asked, want)
	}
}

func TestExternalKmsAccess_Update_Refusals(t *testing.T) {
	f := newAccessFixture(t)
	created := f.create(t, "aws-kms", awsAccessKeyInputs())
	id := created.Key.ID.String()
	name := "renamed"
	unknown := uuid.NewString()

	_, err := f.access.Update(context.Background(), f.actor, unknown, UpdateExternalKmsInput{Name: &name})
	wantStatus(t, err, http.StatusNotFound, "External KMS with ID '"+unknown+"' not found")

	f.permission.allowed[KmsActionEdit] = false
	_, err = f.access.Update(context.Background(), f.actor, id, UpdateExternalKmsInput{Name: &name})
	wantStatus(t, err, http.StatusForbidden, "You are not allowed to edit on kms")

	f.permission.allowed[KmsActionEdit] = true
	f.plan.externalKms = false
	_, err = f.access.Update(context.Background(), f.actor, id, UpdateExternalKmsInput{Name: &name})
	wantStatus(t, err, http.StatusBadRequest, "Failed to update external KMS due to plan restriction. Upgrade to the Enterprise plan.")

	read, err := f.svc.Get(context.Background(), created.Key.ID)
	if err != nil || read.Key.Name != "aws-kms" {
		t.Fatalf("a refused update renamed the key: %v %v", read, err)
	}
}

func TestExternalKmsAccess_Delete_Refusals(t *testing.T) {
	f := newAccessFixture(t)
	created := f.create(t, "aws-kms", awsAccessKeyInputs())
	id := created.Key.ID.String()

	_, err := f.access.Delete(context.Background(), f.actor, id, "gcp")
	wantStatus(t, err, http.StatusBadRequest, "KMS provider mismatch. Expected gcp, got aws")

	f.permission.allowed[KmsActionDelete] = false
	_, err = f.access.Delete(context.Background(), f.actor, id, "")
	wantStatus(t, err, http.StatusForbidden, "You are not allowed to delete on kms")
	if f.count(t) != 1 {
		t.Fatal("a refused delete removed the key")
	}

	f.permission.allowed[KmsActionDelete] = true
	if _, err = f.access.Delete(context.Background(), f.actor, id, "aws"); err != nil {
		t.Fatal(err)
	}
	if f.count(t) != 0 {
		t.Fatal("the key was not deleted")
	}
}

func TestExternalKmsAccess_FetchGcpKeys_NeedsThePlan(t *testing.T) {
	f := newAccessFixture(t)
	f.plan.externalKms = false
	_, err := f.access.FetchGcpKeys(context.Background(), f.actor, models.GcpCredential{}, "global")
	wantStatus(t, err, http.StatusBadRequest, "Failed to fetch GCP KMS keys due to plan restriction. Upgrade to the Enterprise plan.")
	if len(f.providers.opened) != 0 {
		t.Fatal("GCP was contacted without the plan")
	}
}
