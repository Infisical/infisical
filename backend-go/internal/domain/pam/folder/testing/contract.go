package pamfoldertest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/folder/models"
	"github.com/infisical/api/internal/domain/pam/folder/store"
)

// Fixtures seeds what the folder store reads but does not write. FakeStore implements it.
type Fixtures interface {
	NewPamProject(t *testing.T) (orgID uuid.UUID, projectID string)
	NewUser(t *testing.T) uuid.UUID
	AddAccount(t *testing.T, projectID string, folderID uuid.UUID, accessible bool) string
	AddGroupAdmin(t *testing.T, orgID uuid.UUID, projectID string, folderID, userID uuid.UUID)
}

func ptr[T any](v T) *T { return &v }

func names(folders []models.Listed) []string {
	out := make([]string, 0, len(folders))
	for _, f := range folders {
		out = append(out, f.Name)
	}
	return out
}

func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("create, find, rename and delete", func(t *testing.T) {
		_, projectID := fx.NewPamProject(t)
		f, err := s.Create(ctx, projectID, "prod", ptr("production"))
		if err != nil || f == nil || f.Name != "prod" || *f.Description != "production" || f.ProjectID != projectID {
			t.Fatalf("Create = %+v, %v", f, err)
		}
		if dup, err := s.Create(ctx, projectID, "prod", nil); err != nil || dup != nil {
			t.Fatalf("duplicate Create = %+v, %v; want nil", dup, err)
		}
		if _, otherProject := fx.NewPamProject(t); true {
			if other, err := s.Create(ctx, otherProject, "prod", nil); err != nil || other == nil {
				t.Fatalf("same name in another project = %+v, %v", other, err)
			}
		}
		got, err := s.Find(ctx, f.ID)
		if err != nil || got == nil || got.Name != "prod" {
			t.Fatalf("Find = %+v, %v", got, err)
		}
		if missing, err := s.Find(ctx, uuid.New()); err != nil || missing != nil {
			t.Fatalf("Find missing = %+v, %v", missing, err)
		}
		if _, err := s.Create(ctx, projectID, "staging", nil); err != nil {
			t.Fatal(err)
		}
		if _, taken, err := s.Update(ctx, f.ID, models.Update{Name: ptr("staging")}); err != nil || !taken {
			t.Fatalf("rename to a taken name: taken = %v, %v", taken, err)
		}
		updated, taken, err := s.Update(ctx, f.ID, models.Update{Name: ptr("production")})
		if err != nil || taken || updated.Name != "production" || updated.Description == nil {
			t.Fatalf("rename = %+v, %v, %v", updated, taken, err)
		}
		cleared, _, err := s.Update(ctx, f.ID, models.Update{ClearDescription: true})
		if err != nil || cleared.Description != nil || cleared.Name != "production" {
			t.Fatalf("clear description = %+v, %v", cleared, err)
		}
		if missing, taken, err := s.Update(ctx, uuid.New(), models.Update{Name: ptr("x")}); err != nil || taken || missing != nil {
			t.Fatalf("Update missing = %+v, %v, %v", missing, taken, err)
		}
		deleted, err := s.Delete(ctx, f.ID)
		if err != nil || deleted == nil || deleted.ID != f.ID {
			t.Fatalf("Delete = %+v, %v", deleted, err)
		}
		if again, err := s.Delete(ctx, f.ID); err != nil || again != nil {
			t.Fatalf("Delete again = %+v, %v", again, err)
		}
	})

	t.Run("list filters, counts and orders by name", func(t *testing.T) {
		_, projectID := fx.NewPamProject(t)
		b := mustCreate(t, s, projectID, "bravo")
		a := mustCreate(t, s, projectID, "alpha")
		c := mustCreate(t, s, projectID, "charlie_1")
		fx.AddAccount(t, projectID, a.ID, true)
		fx.AddAccount(t, projectID, a.ID, false)
		onlyInB := fx.AddAccount(t, projectID, b.ID, true)
		fx.AddAccount(t, projectID, b.ID, true)

		all, err := s.List(ctx, projectID, store.ListFilter{})
		if err != nil || len(all) != 3 || names(all)[0] != "alpha" || all[0].AccountCount != 2 || all[1].AccountCount != 2 || all[2].AccountCount != 0 {
			t.Fatalf("List all = %+v, %v", all, err)
		}
		accessible := mustList(t, s, projectID, store.ListFilter{OnlyAccessible: true})
		if accessible[0].AccountCount != 1 {
			t.Fatalf("accessible count of alpha = %d, want 1", accessible[0].AccountCount)
		}
		byIDs := mustList(t, s, projectID, store.ListFilter{FolderIDs: []string{c.ID.String()}, AccountIDs: []string{onlyInB}})
		if got := names(byIDs); len(got) != 2 || got[0] != "bravo" || got[1] != "charlie_1" || byIDs[0].AccountCount != 1 {
			t.Fatalf("List by ids = %+v", byIDs)
		}
		searched := mustList(t, s, projectID, store.ListFilter{Search: "E_"})
		if got := names(searched); len(got) != 1 || got[0] != "charlie_1" {
			t.Fatalf("search with a LIKE wildcard = %v", got)
		}
		n, err := s.CountAccounts(ctx, a.ID)
		if err != nil || n != 2 {
			t.Fatalf("CountAccounts = %d, %v", n, err)
		}
	})

	t.Run("org tree count", func(t *testing.T) {
		orgID, projectID := fx.NewPamProject(t)
		for _, name := range []string{"one", "two"} {
			if _, err := s.Create(ctx, projectID, name, nil); err != nil {
				t.Fatal(err)
			}
		}
		n, err := s.CountInOrgTree(ctx, orgID)
		if err != nil || n != 2 {
			t.Fatalf("CountInOrgTree = %d, %v", n, err)
		}
	})

	t.Run("admin memberships", func(t *testing.T) {
		orgID, projectID := fx.NewPamProject(t)
		f := mustCreate(t, s, projectID, "folder")
		userID, groupUser := fx.NewUser(t), fx.NewUser(t)
		actor := store.Actor{UserID: &userID}
		if m, err := s.LockMember(ctx, projectID, f.ID, actor); err != nil || m != nil {
			t.Fatalf("LockMember before = %+v, %v", m, err)
		}
		m, err := s.AddAdmin(ctx, orgID, projectID, f.ID, actor)
		if err != nil || m == nil || !m.IsActive {
			t.Fatalf("AddAdmin = %+v, %v", m, err)
		}
		if again, err := s.AddAdmin(ctx, orgID, projectID, f.ID, actor); err != nil || again != nil {
			t.Fatalf("second AddAdmin = %+v, %v; want nil", again, err)
		}
		locked, err := s.LockMember(ctx, projectID, f.ID, actor)
		if err != nil || locked == nil || locked.ID != m.ID || len(locked.Roles) != 1 || locked.Roles[0].Role != "admin" {
			t.Fatalf("LockMember = %+v, %v", locked, err)
		}
		if err := s.MakeAdmin(ctx, m.ID); err != nil {
			t.Fatal(err)
		}
		fx.AddGroupAdmin(t, orgID, projectID, f.ID, groupUser)
		recipients, err := s.ListAdminRecipients(ctx, projectID, f.ID, time.Now())
		if err != nil || len(recipients) != 2 {
			t.Fatalf("ListAdminRecipients = %+v, %v", recipients, err)
		}
		user, err := s.FindUser(ctx, userID)
		if err != nil || user == nil || user.Email == "" {
			t.Fatalf("FindUser = %+v, %v", user, err)
		}
		if err := s.DeleteMembers(ctx, f.ID); err != nil {
			t.Fatal(err)
		}
		if gone, err := s.LockMember(ctx, projectID, f.ID, actor); err != nil || gone != nil {
			t.Fatalf("LockMember after DeleteMembers = %+v, %v", gone, err)
		}
		if recipients, err := s.ListAdminRecipients(ctx, projectID, f.ID, time.Now()); err != nil || len(recipients) != 0 {
			t.Fatalf("recipients after DeleteMembers = %+v", recipients)
		}
	})
}

func mustCreate(t *testing.T, s store.Store, projectID, name string) *models.Folder {
	t.Helper()
	f, err := s.Create(context.Background(), projectID, name, nil)
	if err != nil {
		t.Fatalf("Create(%s): %v", name, err)
	}
	return f
}

func mustList(t *testing.T, s store.Store, projectID string, filter store.ListFilter) []models.Listed {
	t.Helper()
	folders, err := s.List(context.Background(), projectID, filter)
	if err != nil {
		t.Fatalf("List(%+v): %v", filter, err)
	}
	return folders
}
