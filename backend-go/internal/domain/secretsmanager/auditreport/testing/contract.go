package auditreporttest

import (
	"context"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/models"
	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/store"
)

// Scope is a fresh project, its organization and a user who can request reports.
type Scope struct {
	ProjectID string
	OrgID     string
	UserID    string
}

// RunStoreContract checks s against the behavior the service relies on. newScope must return a
// fresh project and organization each call.
func RunStoreContract(t *testing.T, s store.Store, newScope func(t *testing.T) Scope) {
	ctx := context.Background()
	configs := []models.Config{{Type: models.TypeStaleSecrets, Inputs: map[string]any{"staleDays": float64(90)}}}

	t.Run("Create then FindByID round-trips a project report", func(t *testing.T) {
		sc := newScope(t)
		created, err := s.Create(ctx, models.NewProjectReport(sc.ProjectID, sc.UserID, configs, []string{"a@example.com"}))
		if err != nil || created.ID == "" {
			t.Fatalf("Create = %+v, %v", created, err)
		}
		got, err := s.FindByID(ctx, created.ID)
		if err != nil || got == nil || !got.InProject(sc.ProjectID) || got.OrgID != nil || got.Status != models.StatusPending ||
			*got.RequestedByUserID != sc.UserID || len(got.Configs) != 1 || got.Configs[0].Inputs["staleDays"] != float64(90) ||
			len(got.EmailRecipients) != 1 || got.ResultSummary != nil || got.ErrorMessage != nil || got.CreatedAt.IsZero() {
			t.Fatalf("FindByID = %+v, %v", got, err)
		}
	})

	t.Run("the worker's marks move a report through its states", func(t *testing.T) {
		sc := newScope(t)
		created, err := s.Create(ctx, models.NewProjectReport(sc.ProjectID, sc.UserID, configs, []string{"a@example.com"}))
		if err != nil {
			t.Fatal(err)
		}
		if err := s.MarkProcessing(ctx, created.ID); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.FindByID(ctx, created.ID); got.Status != models.StatusProcessing {
			t.Fatalf("after MarkProcessing = %+v", got)
		}
		if err := s.MarkFailed(ctx, created.ID, "boom"); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.FindByID(ctx, created.ID); got.Status != models.StatusFailed || got.ErrorMessage == nil || *got.ErrorMessage != "boom" {
			t.Fatalf("after MarkFailed = %+v", got)
		}
		results := []models.ResultEntry{{Type: models.TypeStaleSecrets, RowCount: 3, Truncated: true}}
		if err := s.MarkDelivered(ctx, created.ID, models.StatusPartial, results); err != nil {
			t.Fatal(err)
		}
		got, _ := s.FindByID(ctx, created.ID)
		if got.Status != models.StatusPartial || got.ErrorMessage != nil || len(got.ResultSummary) != 1 ||
			got.ResultSummary[0] != results[0] {
			t.Fatalf("after MarkDelivered = %+v", got)
		}
	})

	t.Run("org reports are separate from project reports", func(t *testing.T) {
		sc := newScope(t)
		orgConfigs := []models.Config{{Type: models.TypeOrgUsageSummary, Inputs: map[string]any{}}}
		if _, err := s.Create(ctx, models.NewOrgReport(sc.OrgID, sc.UserID, orgConfigs, []string{"a@example.com"})); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Create(ctx, models.NewProjectReport(sc.ProjectID, sc.UserID, configs, []string{"a@example.com"})); err != nil {
			t.Fatal(err)
		}
		orgReports, err := s.ListByOrg(ctx, sc.OrgID, store.Page{Offset: 0, Limit: 10})
		if err != nil || len(orgReports) != 1 || !orgReports[0].InOrg(sc.OrgID) || orgReports[0].ProjectID != nil {
			t.Fatalf("ListByOrg = %+v, %v", orgReports, err)
		}
		if n, err := s.CountByOrg(ctx, sc.OrgID); err != nil || n != 1 {
			t.Fatalf("CountByOrg = %d, %v", n, err)
		}
		if n, err := s.CountInFlightByOrg(ctx, sc.OrgID); err != nil || n != 1 {
			t.Fatalf("CountInFlightByOrg = %d, %v", n, err)
		}
	})

	t.Run("ListByProject pages newest first", func(t *testing.T) {
		sc := newScope(t)
		var ids []string
		for range 3 {
			r, err := s.Create(ctx, models.NewProjectReport(sc.ProjectID, sc.UserID, configs, []string{}))
			if err != nil {
				t.Fatal(err)
			}
			ids = append(ids, r.ID)
		}
		page, err := s.ListByProject(ctx, sc.ProjectID, store.Page{Offset: 1, Limit: 1})
		if err != nil || len(page) != 1 || page[0].ID != ids[1] {
			t.Fatalf("ListByProject = %+v, %v", page, err)
		}
		if n, err := s.CountByProject(ctx, sc.ProjectID); err != nil || n != 3 {
			t.Fatalf("CountByProject = %d, %v", n, err)
		}
		if n, err := s.CountInFlightByProject(ctx, sc.ProjectID); err != nil || n != 3 {
			t.Fatalf("CountInFlightByProject = %d, %v", n, err)
		}
	})

	t.Run("Delete removes the report; missing ids are nil", func(t *testing.T) {
		sc := newScope(t)
		r, err := s.Create(ctx, models.NewProjectReport(sc.ProjectID, sc.UserID, configs, []string{}))
		if err != nil {
			t.Fatal(err)
		}
		if err := s.Delete(ctx, r.ID); err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{r.ID, "not-a-uuid"} {
			if got, err := s.FindByID(ctx, id); got != nil || err != nil {
				t.Fatalf("FindByID(%s) = %v, %v", id, got, err)
			}
		}
	})
}
