package projecttemplatetest

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projecttemplate/models"
	"github.com/infisical/api/internal/domain/platform/projecttemplate/store"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var errFailWrites = errors.New("project template member write failed")

// RunStoreContract checks behavior every Store must share. newOrg returns a fresh organization id.
func RunStoreContract(t *testing.T, s store.Store, newOrg func(t *testing.T) uuid.UUID) {
	t.Helper()
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	role := models.PackedRole{Slug: "deployer", Name: "Deployer", Permissions: json.RawMessage(`[["read","secrets"]]`)}

	t.Run("missing template is nil", func(t *testing.T) {
		got, err := s.FindByID(ctx, uuid.New(), pgtx.Primary)
		if err != nil || got != nil {
			t.Fatalf("FindByID = %v, %v", got, err)
		}
		deleted, err := s.DeleteByID(ctx, uuid.New())
		if err != nil || deleted != nil {
			t.Fatalf("DeleteByID = %v, %v", deleted, err)
		}
	})

	t.Run("insert, find, list, save and delete round-trip", func(t *testing.T) {
		org := newOrg(t)
		tmpl := models.New(models.NewInput{OrgID: org, Name: "base", Type: projectmodels.TypeSecretManager,
			Roles: []models.PackedRole{role}, ManagedIdentities: []models.ManagedIdentity{{Name: "ci", Roles: []string{"admin"}}}}, now)
		if _, err := s.Insert(ctx, tmpl); err != nil {
			t.Fatal(err)
		}
		got, err := s.FindByID(ctx, tmpl.ID(), pgtx.Primary)
		if err != nil || got == nil {
			t.Fatalf("FindByID = %v, %v", got, err)
		}
		if got.Name() != "base" || len(got.Environments()) != 3 || len(got.Roles()) != 1 || got.Roles()[0].Slug != "deployer" {
			t.Fatalf("round-trip mismatch: %+v", got.Record())
		}
		if len(got.ManagedIdentities()) != 1 || got.ManagedIdentities()[0].Name != "ci" {
			t.Fatalf("managed identities = %+v", got.ManagedIdentities())
		}
		byName, err := s.FindByName(ctx, org, "base")
		if err != nil || byName == nil || byName.ID() != tmpl.ID() {
			t.Fatalf("FindByName = %v, %v", byName, err)
		}
		if other, _ := s.FindByName(ctx, newOrg(t), "base"); other != nil {
			t.Fatal("FindByName crossed orgs")
		}
		kms := models.New(models.NewInput{OrgID: org, Name: "keys", Type: projectmodels.TypeKMS}, now)
		if _, err := s.Insert(ctx, kms); err != nil {
			t.Fatal(err)
		}
		if kmsGot, _ := s.FindByID(ctx, kms.ID(), pgtx.Primary); kmsGot.Environments() != nil || kmsGot.ManagedIdentities() != nil {
			t.Fatalf("nullable columns not null: %+v", kmsGot.Record())
		}
		all, err := s.ListByOrg(ctx, org, "")
		if err != nil || len(all) != 2 {
			t.Fatalf("ListByOrg = %d, %v", len(all), err)
		}
		secrets, _ := s.ListByOrg(ctx, org, projectmodels.TypeSecretManager)
		if len(secrets) != 1 {
			t.Fatalf("ListByOrg(type) = %d", len(secrets))
		}
		if n, err := s.CountByTypeInOrgTree(ctx, org, projectmodels.TypeSecretManager); err != nil || n != 1 {
			t.Fatalf("CountByTypeInOrgTree = %d, %v", n, err)
		}
		got.Apply(models.Change{Name: new("renamed"), ManagedIdentitiesSet: true}, now.Add(time.Second))
		saved, err := s.Save(ctx, got)
		if err != nil || saved.Name() != "renamed" || saved.ManagedIdentities() != nil {
			t.Fatalf("Save = %+v, %v", saved, err)
		}
		if err := s.ReplaceMembers(ctx, tmpl.ID(), models.MemberWrites{Users: []models.UserMember{}}); err != nil {
			t.Fatal(err)
		}
		members, err := s.FindMembers(ctx, tmpl.ID(), pgtx.Primary)
		if err != nil || members.Users == nil || len(members.Users) != 0 {
			t.Fatalf("FindMembers = %+v, %v", members, err)
		}
		deleted, err := s.DeleteByID(ctx, tmpl.ID())
		if err != nil || deleted == nil || deleted.Name() != "renamed" {
			t.Fatalf("DeleteByID = %v, %v", deleted, err)
		}
		if again, _ := s.FindByID(ctx, tmpl.ID(), pgtx.Primary); again != nil {
			t.Fatal("template still present after delete")
		}
	})

	t.Run("org lookups with nothing to find", func(t *testing.T) {
		org := newOrg(t)
		users, err := s.FindOrgUserMemberships(ctx, org, []string{"nobody@example.com"})
		if err != nil || len(users) != 0 {
			t.Fatalf("FindOrgUserMemberships = %v, %v", users, err)
		}
		groups, err := s.FindOrgGroups(ctx, org, []string{"none"})
		if err != nil || len(groups) != 0 {
			t.Fatalf("FindOrgGroups = %v, %v", groups, err)
		}
		ids, err := s.FindOrgIdentities(ctx, org, []uuid.UUID{uuid.New()})
		if err != nil || len(ids) != 0 {
			t.Fatalf("FindOrgIdentities = %v, %v", ids, err)
		}
	})
}
