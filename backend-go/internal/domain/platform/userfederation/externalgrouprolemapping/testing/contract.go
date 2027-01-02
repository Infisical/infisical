package mappingtest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RunStoreContract is the behaviour every store.Store must have. newOrg returns a new org's ID.
func RunStoreContract(t *testing.T, s store.Store, runner pgtx.Runner[store.Store], newOrg func(t *testing.T) uuid.UUID) {
	t.Helper()
	ctx := t.Context()
	find := func(t *testing.T, orgID uuid.UUID) *models.Mappings {
		t.Helper()
		found, err := s.FindByOrgID(ctx, orgID, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		return found
	}
	replace := func(t *testing.T, orgID uuid.UUID, mappings ...models.Mapping) *models.Mappings {
		t.Helper()
		next, err := models.New(orgID, mappings, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		saved, err := s.Replace(ctx, find(t, orgID), next)
		if err != nil {
			t.Fatal(err)
		}
		return saved
	}

	t.Run("an org without mappings has an empty set", func(t *testing.T) {
		if got := find(t, newOrg(t)).Rows(); len(got) != 0 {
			t.Fatalf("got %+v", got)
		}
	})

	t.Run("replace inserts, updates in place and deletes, within the org only", func(t *testing.T) {
		orgID, other := newOrg(t), newOrg(t)
		replace(t, other, models.Mapping{GroupName: "eng", Role: "member"})
		first := replace(t, orgID, models.Mapping{GroupName: "eng", Role: "member"}, models.Mapping{GroupName: "ops", Role: "admin"})
		if len(first.Rows()) != 2 {
			t.Fatalf("got %+v", first.Rows())
		}
		engID := find(t, orgID).RoleFor("eng")
		if engID == nil || engID.Role != "member" {
			t.Fatalf("got %+v", engID)
		}
		var engRowID uuid.UUID
		for _, r := range first.Rows() {
			if r.GroupName == "eng" {
				engRowID = r.ID
			}
		}

		saved := replace(t, orgID, models.Mapping{GroupName: "eng", Role: models.RoleNoAccess}, models.Mapping{GroupName: "sales", Role: "member"})
		if len(saved.Rows()) != 2 {
			t.Fatalf("Replace returned %+v, want the updated and the inserted row", saved.Rows())
		}
		now := find(t, orgID)
		if len(now.Rows()) != 2 || now.RoleFor("ops") != nil || now.RoleFor("sales") == nil || now.RoleFor("eng").Role != models.RoleNoAccess {
			t.Fatalf("got %+v", now.Rows())
		}
		for _, r := range now.Rows() {
			if r.GroupName == "eng" && r.ID != engRowID {
				t.Fatal("the kept group got a new row")
			}
			if r.OrgID != orgID || r.CreatedAt.IsZero() {
				t.Fatalf("bad row %+v", r)
			}
		}
		if got := find(t, other); len(got.Rows()) != 1 || got.RoleFor("eng").Role != "member" {
			t.Fatalf("another org changed: %+v", got.Rows())
		}
	})

	t.Run("rename moves a group's mapping", func(t *testing.T) {
		orgID := newOrg(t)
		replace(t, orgID, models.Mapping{GroupName: "eng", Role: "member"})
		if err := s.RenameGroup(ctx, orgID, "eng", "engineering"); err != nil {
			t.Fatal(err)
		}
		if now := find(t, orgID); now.RoleFor("eng") != nil || now.RoleFor("engineering") == nil {
			t.Fatalf("got %+v", now.Rows())
		}
	})

	t.Run("the org lock is taken inside a transaction", func(t *testing.T) {
		orgID := newOrg(t)
		err := runner.Run(ctx, func(ctx context.Context, stores store.Store, _ *pgtx.Tx) error {
			return stores.LockOrgMappings(ctx, orgID)
		})
		if err != nil {
			t.Fatal(err)
		}
	})
}
