package accesscontroltest

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type GroupFixtures interface {
	NewOrg() uuid.UUID
	NewSubOrg(rootOrgID uuid.UUID) uuid.UUID
}

// RunGroupsContract is what every store.Groups must do.
func RunGroupsContract(t *testing.T, s store.Groups, fx GroupFixtures) {
	t.Helper()
	ctx := t.Context()
	insert := func(t *testing.T, org uuid.UUID, name string) *models.Group {
		t.Helper()
		group, err := s.Insert(ctx, models.NewGroup(org, name, name, time.Now()))
		if err != nil {
			t.Fatal(err)
		}
		return group
	}
	wantTaken := func(t *testing.T, err error) {
		t.Helper()
		var apiErr *errutil.Error
		if !errors.As(err, &apiErr) || apiErr.Status != http.StatusBadRequest ||
			apiErr.Message != "This name or slug is already in use by another group in your organization. Please choose a different one." {
			t.Fatalf("got %v", err)
		}
	}

	t.Run("lists only the org's own groups, ordered by id, with the count", func(t *testing.T) {
		root := fx.NewOrg()
		sub := fx.NewSubOrg(root)
		insert(t, root, "a")
		insert(t, root, "b")
		insert(t, root, "c")
		insert(t, sub, "a")

		all, err := s.ListOwnedByOrg(ctx, store.OwnGroupsQuery{OrgID: root}, 0, 0)
		if err != nil || len(all) != 3 {
			t.Fatalf("got %d, %v", len(all), err)
		}
		for i := 1; i < len(all); i++ {
			if all[i-1].ID().String() >= all[i].ID().String() {
				t.Errorf("expected ascending ids, got %s then %s", all[i-1].ID(), all[i].ID())
			}
		}
		page, _ := s.ListOwnedByOrg(ctx, store.OwnGroupsQuery{OrgID: root}, 1, 1)
		if len(page) != 1 || page[0].ID() != all[1].ID() {
			t.Errorf("got %v", page)
		}
		if count, _ := s.CountOwnedByOrg(ctx, store.OwnGroupsQuery{OrgID: root}); count != 3 {
			t.Errorf("got %d", count)
		}
		name := "b"
		if named, _ := s.ListOwnedByOrg(ctx, store.OwnGroupsQuery{OrgID: root, Name: &name}, 0, 0); len(named) != 1 || named[0].Name() != "b" {
			t.Errorf("got %v", named)
		}
		id := all[0].ID()
		if count, _ := s.CountOwnedByOrg(ctx, store.OwnGroupsQuery{OrgID: sub, ID: &id}); count != 0 {
			t.Errorf("expected the root's group not to be the sub-org's, got %d", count)
		}
		for _, org := range []uuid.UUID{root, sub} {
			if count, err := s.CountInOrgTree(ctx, org, pgtx.Primary); err != nil || count != 4 {
				t.Errorf("got %d, %v", count, err)
			}
		}
	})

	t.Run("finds a group by id or exact name within its owner", func(t *testing.T) {
		org, other := fx.NewOrg(), fx.NewOrg()
		group := insert(t, org, "Platform")
		if found, _ := s.FindOwnedByOrg(ctx, org, group.ID()); found == nil || found.Name() != "Platform" || found.CreatedAt().IsZero() {
			t.Errorf("got %v", found)
		}
		if found, err := s.FindOwnedByOrg(ctx, other, group.ID()); err != nil || found != nil {
			t.Errorf("got %v, %v", found, err)
		}
		if found, _ := s.FindOwnedByOrgByName(ctx, org, "Platform"); found == nil || found.ID() != group.ID() {
			t.Errorf("got %v", found)
		}
		if found, _ := s.FindOwnedByOrgByName(ctx, org, "platform"); found != nil {
			t.Error("expected the name to match case-sensitively")
		}
		if found, _ := s.FindByIDForUpdate(ctx, group.ID()); found == nil || found.ID() != group.ID() {
			t.Errorf("got %v", found)
		}
		if found, err := s.FindByIDForUpdate(ctx, uuid.New()); err != nil || found != nil {
			t.Errorf("got %v, %v", found, err)
		}
	})

	t.Run("refuses a name or slug another group of the org uses", func(t *testing.T) {
		org := fx.NewOrg()
		insert(t, org, "taken")
		_, err := s.Insert(ctx, models.NewGroup(org, "taken", "other-slug", time.Now()))
		wantTaken(t, err)
		_, err = s.Insert(ctx, models.NewGroup(org, "Other Name", "taken", time.Now()))
		wantTaken(t, err)
		if count, _ := s.CountOwnedByOrg(ctx, store.OwnGroupsQuery{OrgID: org}); count != 1 {
			t.Errorf("got %d", count)
		}
		insert(t, fx.NewOrg(), "taken")

		free := insert(t, org, "free")
		name := "taken"
		free.Rename(&name, "")
		_, err = s.Save(ctx, free)
		wantTaken(t, err)
		if stored, _ := s.FindOwnedByOrg(ctx, org, free.ID()); stored.Name() != "free" {
			t.Errorf("expected the refused rename not stored, got %q", stored.Name())
		}
	})

	t.Run("saves a rename", func(t *testing.T) {
		org := fx.NewOrg()
		group := insert(t, org, "before")
		name := "After"
		group.Rename(&name, "After Slug")
		saved, err := s.Save(ctx, group)
		if err != nil || saved.Name() != "After" || saved.Slug() != "after-slug" {
			t.Fatalf("got %v, %v", saved, err)
		}
	})
}
