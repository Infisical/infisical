package accessapprovalpolicytest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/store"
)

// Fixtures are rows the contract needs: a project of OrgID with two environments in that order, a user and a group.
type Fixtures struct {
	ProjectID string
	OrgID     uuid.UUID
	Envs      [2]models.Environment
	UserID    string
	Username  string
	GroupID   string
	// Seed writes a secret-access policy with its steps, bypassers and delegated approval.
	Seed func(ctx context.Context, rec models.PolicyRecord) error
}

func ptr[T any](v T) *T { return &v }

func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := context.Background()
	created := time.Now().Add(-time.Hour).Truncate(time.Millisecond)
	seed := func(name, path string, offset time.Duration, envs ...models.Environment) models.PolicyRecord {
		t.Helper()
		rec := models.PolicyRecord{ID: uuid.New(), Name: name, ProjectID: fx.ProjectID, OrganizationID: fx.OrgID,
			EnforcementLevel: "hard", BypassForMachineIdentities: ptr(false),
			Constraints: models.Constraints{AllowedSelfApprovals: false, MaxTimePeriod: ptr("1h"), RequireJustification: true}.Envelope(),
			CreatedAt:   created.Add(offset), UpdatedAt: created.Add(offset), SecretPath: path, Environments: envs,
			Steps: []models.Step{
				{StepNumber: 1, RequiredApprovals: 2, Approvers: []models.Approver{{Type: models.ApproverUser, ID: fx.UserID, Name: &fx.Username}}},
				{StepNumber: 2, RequiredApprovals: 1, Approvers: []models.Approver{{Type: models.ApproverGroup, ID: fx.GroupID}}},
			},
			Bypassers: []models.Approver{{Type: models.ApproverUser, ID: fx.UserID, Name: &fx.Username}, {Type: models.ApproverGroup, ID: fx.GroupID}}}
		if err := fx.Seed(ctx, rec); err != nil {
			t.Fatalf("seed: %v", err)
		}
		return rec
	}
	newer := seed("newer", "/b", time.Minute, fx.Envs[1])
	older := seed("older", "/a", 0, fx.Envs[0], fx.Envs[1])

	t.Run("find by id reads the full policy", func(t *testing.T) {
		got, err := s.Find(ctx, store.Filter{PolicyID: ptr(older.ID.String()), OrganizationID: &fx.OrgID})
		if err != nil || len(got) != 1 {
			t.Fatalf("find: %v %v", got, err)
		}
		p, rec := got[0], got[0].Record()
		c := p.Constraints()
		if p.SecretPath() != "/a" || len(rec.Environments) != 2 || p.Environment().Slug != fx.Envs[0].Slug || p.Approvals() != 2 ||
			c.AllowedSelfApprovals || !c.RequireJustification || c.MaxTimePeriod == nil || *c.MaxTimePeriod != "1h" || c.RequestExpirationTime != nil {
			t.Fatalf("policy %+v constraints %+v", rec, c)
		}
		if len(rec.Steps) != 2 || rec.Steps[0].Approvers[0].ID != fx.UserID || *rec.Steps[0].Approvers[0].Name != fx.Username ||
			rec.Steps[1].Approvers[0].Type != models.ApproverGroup || len(rec.Bypassers) != 2 || rec.Delegated != nil {
			t.Fatalf("reviewers %+v bypassers %+v", rec.Steps, rec.Bypassers)
		}
	})

	t.Run("find filters by project, environment and organization", func(t *testing.T) {
		all, err := s.Find(ctx, store.Filter{ProjectID: &fx.ProjectID})
		if err != nil || len(all) != 2 || all[0].ID() != older.ID || all[1].ID() != newer.ID {
			t.Fatalf("by project: %v %v", all, err)
		}
		inFirst, err := s.Find(ctx, store.Filter{ProjectID: &fx.ProjectID, EnvID: &fx.Envs[0].ID})
		if err != nil || len(inFirst) != 1 || inFirst[0].ID() != older.ID {
			t.Fatalf("by env: %v %v", inFirst, err)
		}
		other := uuid.New()
		if none, err := s.Find(ctx, store.Filter{PolicyID: ptr(older.ID.String()), OrganizationID: &other}); err != nil || len(none) != 0 {
			t.Fatalf("other org: %v %v", none, err)
		}
	})

	t.Run("conflicts match the exact path in the environments asked about", func(t *testing.T) {
		got, err := s.FindConflict(ctx, []uuid.UUID{fx.Envs[1].ID}, "/b", nil)
		if err != nil || got == nil || got.PolicyID != newer.ID || got.EnvID != fx.Envs[1].ID {
			t.Fatalf("conflict: %+v %v", got, err)
		}
		if got, err := s.FindConflict(ctx, []uuid.UUID{fx.Envs[0].ID}, "/b", nil); err != nil || got != nil {
			t.Fatalf("other env: %+v %v", got, err)
		}
		if got, err := s.FindConflict(ctx, []uuid.UUID{fx.Envs[1].ID}, "/b", &newer.ID); err != nil || got != nil {
			t.Fatalf("excluded: %+v %v", got, err)
		}
	})

	t.Run("replace environments moves the policy", func(t *testing.T) {
		if err := s.ReplaceEnvironments(ctx, newer.ID, []uuid.UUID{fx.Envs[0].ID}, "/c"); err != nil {
			t.Fatal(err)
		}
		got, err := s.Find(ctx, store.Filter{PolicyID: ptr(newer.ID.String())})
		if err != nil || len(got) != 1 || got[0].SecretPath() != "/c" || len(got[0].Environments()) != 1 || got[0].Environment().ID != fx.Envs[0].ID {
			t.Fatalf("replaced: %v %v", got, err)
		}
	})
}
