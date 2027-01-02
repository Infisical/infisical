package projectstest

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/domain/platform/projects/store"
	"github.com/infisical/api/internal/platform/errutil"
)

// Fixtures creates the rows other domains own. Postgres inserts them; the fake records them.
type Fixtures struct {
	NewOrg    func(t *testing.T) uuid.UUID
	NewSubOrg func(t *testing.T, rootOrgID uuid.UUID) uuid.UUID
	// NewUserMember creates a user with a direct membership in the project and returns its id.
	NewUserMember func(t *testing.T, orgID uuid.UUID, projectID string) uuid.UUID
}

func insert(t *testing.T, s store.Store, orgID uuid.UUID, name, slug string, projectType models.Type) *models.Project {
	t.Helper()
	project, err := s.Insert(t.Context(), models.New(models.NewInput{OrgID: orgID, Name: name, Slug: slug, Type: projectType}, time.Now()))
	if err != nil {
		t.Fatalf("Insert(%s): %v", slug, err)
	}
	return project
}

func softDelete(t *testing.T, s store.Store, project *models.Project, gracePeriod bool) *models.Project {
	t.Helper()
	project.SoftDelete(false, gracePeriod, models.DeletedBy{Type: "user", ID: uuid.New()}, time.Now())
	deleted, err := s.SoftDelete(t.Context(), project)
	if err != nil || deleted == nil {
		t.Fatalf("SoftDelete: %+v %v", deleted, err)
	}
	return deleted
}

func assertBadRequest(t *testing.T, err error) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Status != http.StatusBadRequest {
		t.Fatalf("want a 400, got %v", err)
	}
}

// RunStoreContract is the behaviour every store.Store must have.
// Spec: backend/src/domains/platform/projects/ce/testing/project-store-contract.ts.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("update preserves omitted fields and refuses a held slug without changing state", func(t *testing.T) {
		org := fx.NewOrg(t)
		p := insert(t, s, org, "Before", "before", models.TypeSecretManager)
		insert(t, s, org, "Taken", "taken", models.TypeSecretManager)
		name, slug, disable := "After", "taken", false
		before, err := s.FindVersion(ctx, p.ID())
		if err != nil || before == nil {
			t.Fatalf("FindVersion: %v %v", before, err)
		}
		_, err = s.Update(ctx, p.ID(), &models.Update{Name: &name, Slug: &slug})
		assertBadRequest(t, err)
		unchanged, err := s.FindByID(ctx, p.ID())
		if err != nil || unchanged == nil || unchanged.Name() != "Before" || unchanged.Slug() != "before" {
			t.Fatalf("rejected update changed project: %v %v", unchanged, err)
		}
		updated, err := s.Update(ctx, p.ID(), &models.Update{Name: &name, SecretSharing: &disable})
		if err != nil || updated == nil || updated.Name() != name || updated.Slug() != "before" || updated.Record().SecretSharing {
			t.Fatalf("Update: %v %v", updated, err)
		}
		after, err := s.FindVersion(ctx, p.ID())
		if err != nil || after == nil || !after.UpdatedAt.After(before.UpdatedAt) {
			t.Fatalf("updated revision: %v %v", after, err)
		}
		missing := uuid.NewString()
		if v, err := s.FindVersion(ctx, missing); v != nil || err != nil {
			t.Fatalf("FindVersion missing: %v %v", v, err)
		}
		if v, err := s.Update(ctx, missing, &models.Update{}); v != nil || err != nil {
			t.Fatalf("Update missing: %v %v", v, err)
		}
	})

	t.Run("insert, find by id and slug, refuse a duplicate slug in the same org", func(t *testing.T) {
		orgID := fx.NewOrg(t)
		stored := insert(t, s, orgID, "Payments", "payments", models.TypeSecretManager)
		rec := stored.Record()
		if rec.Version != models.VersionV3 || rec.PitVersionLimit != 10 || !rec.SecretSharing || !rec.SecretBlindIndexEnabled ||
			rec.DefaultMembershipRole != "member" || rec.DeleteAfter != nil {
			t.Fatalf("unexpected stored project: %+v", rec)
		}
		if byID, err := s.FindByID(ctx, stored.ID()); err != nil || byID == nil || byID.ID() != stored.ID() {
			t.Fatalf("FindByID: %+v %v", byID, err)
		}
		if bySlug, err := s.FindBySlug(ctx, orgID, "payments"); err != nil || bySlug == nil || bySlug.ID() != stored.ID() {
			t.Fatalf("FindBySlug: %+v %v", bySlug, err)
		}
		_, err := s.Insert(ctx, models.New(models.NewInput{OrgID: orgID, Name: "Payments 2", Slug: "payments", Type: models.TypeSecretManager}, time.Now()))
		assertBadRequest(t, err)
		insert(t, s, fx.NewOrg(t), "Payments", "payments", models.TypeSecretManager)
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		missing := uuid.NewString()
		if got, err := s.FindByID(ctx, missing); got != nil || err != nil {
			t.Fatalf("FindByID: %+v %v", got, err)
		}
		if got, err := s.FindBySlug(ctx, fx.NewOrg(t), "nope"); got != nil || err != nil {
			t.Fatalf("FindBySlug: %+v %v", got, err)
		}
		if got, err := s.FindIncludingDeleted(ctx, missing); got != nil || err != nil {
			t.Fatalf("FindIncludingDeleted: %+v %v", got, err)
		}
		if got, err := s.Delete(ctx, missing); got != nil || err != nil {
			t.Fatalf("Delete: %+v %v", got, err)
		}
		if got, err := s.Restore(ctx, missing, time.Now()); got != nil || err != nil {
			t.Fatalf("Restore: %+v %v", got, err)
		}
	})

	t.Run("an over-long name is a 400", func(t *testing.T) {
		long := make([]byte, 300)
		for i := range long {
			long[i] = 'a'
		}
		_, err := s.Insert(ctx, models.New(models.NewInput{OrgID: fx.NewOrg(t), Name: string(long), Slug: "long", Type: models.TypeSecretManager}, time.Now()))
		assertBadRequest(t, err)
	})

	t.Run("soft delete hides from live reads, restores within grace, and expires", func(t *testing.T) {
		orgID := fx.NewOrg(t)
		project := insert(t, s, orgID, "Billing", "billing", models.TypeSecretManager)
		deleted := softDelete(t, s, project, true)
		if deleted.DeleteAfter() == nil || deleted.Slug() != "billing" {
			t.Fatalf("unexpected deleted project: %+v", deleted.Record())
		}
		if live, err := s.FindByID(ctx, project.ID()); live != nil || err != nil {
			t.Fatalf("FindByID after delete: %+v %v", live, err)
		}
		if live, err := s.FindBySlug(ctx, orgID, "billing"); live != nil || err != nil {
			t.Fatalf("FindBySlug after delete: %+v %v", live, err)
		}
		if any, err := s.FindIncludingDeleted(ctx, project.ID()); err != nil || any == nil {
			t.Fatalf("FindIncludingDeleted: %+v %v", any, err)
		}
		held, holderDeleteAfter, err := s.FindSlugHolder(ctx, orgID, "billing")
		if err != nil || !held || holderDeleteAfter == nil {
			t.Fatalf("FindSlugHolder: %v %v %v", held, holderDeleteAfter, err)
		}
		if again, err := s.SoftDelete(ctx, deleted); again != nil || err != nil {
			t.Fatalf("second SoftDelete: %+v %v", again, err)
		}

		restored, err := s.Restore(ctx, project.ID(), time.Now())
		if err != nil || restored == nil || restored.DeleteAfter() != nil || restored.Record().DeletedByActorID != nil {
			t.Fatalf("Restore: %+v %v", restored, err)
		}
		if again, err := s.Expire(ctx, restored); again != nil || err != nil {
			t.Fatalf("Expire of a live project: %+v %v", again, err)
		}

		deletedAgain := softDelete(t, s, restored, true)
		deletedAgain.Expire(time.Now())
		expired, err := s.Expire(ctx, deletedAgain)
		if err != nil || expired == nil || expired.Slug() == "billing" {
			t.Fatalf("Expire: %+v %v", expired, err)
		}
		if late, err := s.Restore(ctx, project.ID(), time.Now().Add(time.Second)); late != nil || err != nil {
			t.Fatalf("Restore after expiry: %+v %v", late, err)
		}
		if held, _, err := s.FindSlugHolder(ctx, orgID, "billing"); held || err != nil {
			t.Fatalf("slug still held after expiry: %v %v", held, err)
		}
		if gone, err := s.Delete(ctx, project.ID()); err != nil || gone == nil {
			t.Fatalf("Delete: %+v %v", gone, err)
		}
		if any, err := s.FindIncludingDeleted(ctx, project.ID()); any != nil || err != nil {
			t.Fatalf("still stored after Delete: %+v %v", any, err)
		}
	})

	t.Run("list by ids keeps live projects of the given orgs, ordered by name", func(t *testing.T) {
		orgID, otherOrg := fx.NewOrg(t), fx.NewOrg(t)
		zulu := insert(t, s, orgID, "zulu", "zulu", models.TypeSecretManager)
		alpha := insert(t, s, orgID, "Alpha", "alpha", models.TypeKMS)
		gone := softDelete(t, s, insert(t, s, orgID, "gone", "gone", models.TypeSecretManager), true)
		foreign := insert(t, s, otherOrg, "foreign", "foreign", models.TypeSecretManager)

		got, err := s.ListByIDs(ctx, []string{zulu.ID(), alpha.ID(), gone.ID(), foreign.ID()}, []uuid.UUID{orgID})
		if err != nil || len(got) != 2 || got[0].ID() != alpha.ID() || got[1].ID() != zulu.ID() {
			t.Fatalf("ListByIDs: %+v %v", got, err)
		}
		if none, err := s.ListByIDs(ctx, nil, []uuid.UUID{orgID}); err != nil || len(none) != 0 {
			t.Fatalf("ListByIDs(no ids): %+v %v", none, err)
		}
	})

	t.Run("labels, newest id and the org page", func(t *testing.T) {
		orgID, otherOrg := fx.NewOrg(t), fx.NewOrg(t)
		alpha := insert(t, s, orgID, "alpha", "alpha", models.TypeSecretManager)
		time.Sleep(5 * time.Millisecond)
		beta := insert(t, s, orgID, "beta", "beta", models.TypeSecretManager)
		time.Sleep(5 * time.Millisecond)
		gone := softDelete(t, s, insert(t, s, orgID, "gone", "gone", models.TypeSecretManager), true)
		foreign := insert(t, s, otherOrg, "foreign", "foreign", models.TypeKMS)
		ids := []string{alpha.ID(), gone.ID(), foreign.ID(), "missing"}

		all, err := s.FindLabels(ctx, ids, true)
		if err != nil || len(all) != 3 {
			t.Fatalf("FindLabels(including deleted): %+v %v", all, err)
		}
		live, err := s.FindLabels(ctx, ids, false)
		if err != nil || len(live) != 2 {
			t.Fatalf("FindLabels(live): %+v %v", live, err)
		}
		for _, label := range live {
			if label.ID == foreign.ID() && (label.Name != "foreign" || label.Type != models.TypeKMS || label.OrgID != otherOrg) {
				t.Fatalf("unexpected label: %+v", label)
			}
		}
		if none, err := s.FindLabels(ctx, nil, true); err != nil || len(none) != 0 {
			t.Fatalf("FindLabels(no ids): %+v %v", none, err)
		}

		if id, err := s.FindNewestID(ctx, orgID, models.TypeSecretManager, false); err != nil || id != gone.ID() {
			t.Fatalf("FindNewestID: %q %v", id, err)
		}
		if id, err := s.FindNewestID(ctx, orgID, models.TypeSecretManager, true); err != nil || id != beta.ID() {
			t.Fatalf("FindNewestID(live): %q %v", id, err)
		}
		if id, err := s.FindNewestID(ctx, orgID, models.TypeKMS, false); err != nil || id != "" {
			t.Fatalf("FindNewestID(no project): %q %v", id, err)
		}

		page, total, err := s.ListInOrg(ctx, orgID, models.OrgPage{})
		if err != nil || total != 2 || len(page) != 2 || page[0].ID() != alpha.ID() || page[1].ID() != beta.ID() {
			t.Fatalf("ListInOrg: %+v %d %v", page, total, err)
		}
		page, total, err = s.ListInOrg(ctx, orgID, models.OrgPage{Limit: 1, Offset: 1})
		if err != nil || total != 2 || len(page) != 1 || page[0].ID() != beta.ID() {
			t.Fatalf("ListInOrg(second page): %+v %d %v", page, total, err)
		}
		page, total, err = s.ListInOrg(ctx, orgID, models.OrgPage{Search: "ALP"})
		if err != nil || total != 1 || len(page) != 1 || page[0].ID() != alpha.ID() {
			t.Fatalf("ListInOrg(search): %+v %d %v", page, total, err)
		}
		if page, total, err = s.ListInOrg(ctx, orgID, models.OrgPage{Offset: 5}); err != nil || total != 0 || len(page) != 0 {
			t.Fatalf("ListInOrg(past the end): %+v %d %v", page, total, err)
		}
	})

	t.Run("search filters, pages, and flags membership", func(t *testing.T) {
		orgID := fx.NewOrg(t)
		api := insert(t, s, orgID, "api", "api", models.TypeSecretManager)
		insert(t, s, orgID, "api_keys", "api-keys", models.TypeKMS)
		insert(t, s, orgID, "web", "web", models.TypeSecretManager)
		softDelete(t, s, insert(t, s, orgID, "api-old", "api-old", models.TypeSecretManager), true)
		memberID := fx.NewUserMember(t, orgID, api.ID())
		member := models.Member{IsUser: true, ID: memberID}

		all, total, err := s.Search(ctx, models.Search{OrgID: orgID, Member: member, SortBy: models.SearchSortName, Limit: 2})
		if err != nil || total != 3 || len(all) != 2 || all[0].Project.Name() != "api" || all[1].Project.Name() != "api_keys" {
			t.Fatalf("Search page 1: %+v %d %v", all, total, err)
		}
		if !all[0].IsMember || !all[0].IsDirectMember || all[1].IsMember || all[1].IsDirectMember {
			t.Fatalf("membership flags: %+v", all)
		}
		page2, total, err := s.Search(ctx, models.Search{OrgID: orgID, Member: member, SortBy: models.SearchSortName, Limit: 2, Offset: 2})
		if err != nil || total != 3 || len(page2) != 1 || page2[0].Project.Name() != "web" {
			t.Fatalf("Search page 2: %+v %d %v", page2, total, err)
		}
		desc, _, err := s.Search(ctx, models.Search{OrgID: orgID, Member: member, SortBy: models.SearchSortName, Descending: true, Limit: 10})
		if err != nil || len(desc) != 3 || desc[0].Project.Name() != "web" {
			t.Fatalf("Search descending: %+v %v", desc, err)
		}
		byName, _, err := s.Search(ctx, models.Search{OrgID: orgID, Member: member, Name: "API_", SortBy: models.SearchSortName, Limit: 10})
		if err != nil || len(byName) != 1 || byName[0].Project.Name() != "api_keys" {
			t.Fatalf("Search by name: %+v %v", byName, err)
		}
		byType, _, err := s.Search(ctx, models.Search{OrgID: orgID, Member: member, Type: models.TypeKMS, SortBy: models.SearchSortName, Limit: 10})
		if err != nil || len(byType) != 1 || byType[0].Project.Name() != "api_keys" {
			t.Fatalf("Search by type: %+v %v", byType, err)
		}
		byIDs, _, err := s.Search(ctx, models.Search{OrgID: orgID, Member: member, ProjectIDs: []string{api.ID()}, SortBy: models.SearchSortName, Limit: 10})
		if err != nil || len(byIDs) != 1 || byIDs[0].Project.ID() != api.ID() {
			t.Fatalf("Search by ids: %+v %v", byIDs, err)
		}
		stranger, _, err := s.Search(ctx, models.Search{OrgID: orgID, Member: models.Member{IsUser: true, ID: uuid.New()}, SortBy: models.SearchSortName, Limit: 10})
		if err != nil || len(stranger) != 3 || stranger[0].IsMember {
			t.Fatalf("Search as a stranger: %+v %v", stranger, err)
		}
	})

	t.Run("list deleted returns projects inside their grace period", func(t *testing.T) {
		orgID := fx.NewOrg(t)
		insert(t, s, orgID, "live", "live", models.TypeSecretManager)
		pending := softDelete(t, s, insert(t, s, orgID, "pending", "pending", models.TypeSecretManager), true)
		softDelete(t, s, insert(t, s, orgID, "purging", "purging", models.TypeSecretManager), false)
		softDelete(t, s, insert(t, s, orgID, "pending-kms", "pending-kms", models.TypeKMS), true)

		got, err := s.ListDeleted(ctx, orgID, models.TypeSecretManager, time.Now())
		if err != nil || len(got) != 1 || got[0].ID != pending.ID() || got[0].DeletedBy != nil {
			t.Fatalf("ListDeleted: %+v %v", got, err)
		}
		if every, err := s.ListDeleted(ctx, orgID, "", time.Now()); err != nil || len(every) != 2 {
			t.Fatalf("ListDeleted(every type): %+v %v", every, err)
		}
	})

	t.Run("count workspaces counts live quota projects of the org and its sub-orgs", func(t *testing.T) {
		orgID := fx.NewOrg(t)
		subOrg := fx.NewSubOrg(t, orgID)
		insert(t, s, orgID, "a", "a", models.TypeSecretManager)
		insert(t, s, orgID, "b", "b", models.TypeKMS)
		insert(t, s, subOrg, "c", "c", models.TypeSecretManager)
		insert(t, s, orgID, "certs", "certs", models.TypeCertificateManager)
		softDelete(t, s, insert(t, s, orgID, "d", "d", models.TypeSecretManager), true)
		insert(t, s, fx.NewOrg(t), "e", "e", models.TypeSecretManager)

		if count, err := s.CountWorkspaces(ctx, orgID); err != nil || count != 3 {
			t.Fatalf("CountWorkspaces: %d %v", count, err)
		}
	})
}
