package secretchangepolicytest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/store"
)

// Fixtures are rows the contract needs: a project of OrgID with two environments in that order, a user and a group
// whose only member is GroupMemberID.
type Fixtures struct {
	ProjectID     string
	OrgID         uuid.UUID
	Envs          [2]models.Environment
	UserID        string
	Username      string
	GroupID       string
	GroupMemberID string
	// Seed writes a secret-change policy with a single approval step.
	Seed func(ctx context.Context, rec models.PolicyRecord) error
}

func ptr[T any](v T) *T { return &v }

func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := context.Background()
	created := time.Now().Add(-time.Hour).Truncate(time.Millisecond)
	seed := func(name string, offset time.Duration, envs ...models.GovernedEnvironment) models.PolicyRecord {
		t.Helper()
		rec := models.PolicyRecord{ID: uuid.New(), Name: name, ProjectID: fx.ProjectID, OrganizationID: fx.OrgID,
			EnforcementLevel: "hard", BypassForMachineIdentities: ptr(true),
			Constraints: []byte(`{"constraints":{"allowedSelfApprovals":false}}`),
			CreatedAt:   created.Add(offset), UpdatedAt: created.Add(offset), Environments: envs, RequiredApprovals: ptr(2),
			UserApproverIDs: []string{fx.UserID, fx.GroupMemberID},
			Approvers:       []models.Approver{{Type: models.ApproverUser, ID: fx.UserID, Username: &fx.Username}, {Type: models.ApproverGroup, ID: fx.GroupID}},
			Bypassers:       []models.Approver{{Type: models.ApproverGroup, ID: fx.GroupID}}}
		if err := fx.Seed(ctx, rec); err != nil {
			t.Fatalf("seed: %v", err)
		}
		return rec
	}
	newer := seed("newer", time.Minute, models.GovernedEnvironment{Environment: fx.Envs[1], SecretPath: "/b"})
	older := seed("older", 0, models.GovernedEnvironment{Environment: fx.Envs[0], SecretPath: "/a/**"},
		models.GovernedEnvironment{Environment: fx.Envs[1], SecretPath: "/a/**"})

	t.Run("find by id reads the full policy", func(t *testing.T) {
		got, err := s.Find(ctx, store.Filter{PolicyID: ptr(older.ID.String()), OrganizationID: &fx.OrgID})
		if err != nil || len(got) != 1 {
			t.Fatalf("find: %v %v", got, err)
		}
		p := got[0]
		rec := p.Record()
		if p.SecretPath() != "/a/**" || len(rec.Environments) != 2 || rec.Environments[0].Slug != fx.Envs[0].Slug ||
			p.Approvals() != 2 || p.AllowedSelfApprovals() || !p.BypassForMachineIdentities() {
			t.Fatalf("policy %+v", rec)
		}
		if len(rec.Approvers) != 2 || rec.Approvers[0].Type != models.ApproverUser || *rec.Approvers[0].Username != fx.Username ||
			rec.Approvers[1].ID != fx.GroupID || len(rec.Bypassers) != 1 || rec.Bypassers[0].Type != models.ApproverGroup {
			t.Fatalf("approvers %+v bypassers %+v", rec.Approvers, rec.Bypassers)
		}
		if len(rec.UserApproverIDs) != 2 || rec.UserApproverIDs[0] != fx.UserID || rec.UserApproverIDs[1] != fx.GroupMemberID {
			t.Fatalf("user approvers %v", rec.UserApproverIDs)
		}
	})

	t.Run("another organization reads nothing", func(t *testing.T) {
		got, err := s.Find(ctx, store.Filter{PolicyID: ptr(older.ID.String()), OrganizationID: ptr(uuid.New())})
		if err != nil || len(got) != 0 {
			t.Fatalf("want none, got %v %v", got, err)
		}
	})

	t.Run("project lists oldest first", func(t *testing.T) {
		got, err := s.Find(ctx, store.Filter{ProjectID: &fx.ProjectID})
		if err != nil || len(got) != 2 || got[0].ID() != older.ID || got[1].ID() != newer.ID {
			t.Fatalf("list: %v %v", got, err)
		}
	})

	t.Run("environment filter narrows environments", func(t *testing.T) {
		got, err := s.Find(ctx, store.Filter{EnvID: &fx.Envs[1].ID})
		if err != nil || len(got) != 2 {
			t.Fatalf("by env: %v %v", got, err)
		}
		for _, p := range got {
			if envs := p.Environments(); len(envs) != 1 || envs[0].ID != fx.Envs[1].ID {
				t.Fatalf("environments %+v", envs)
			}
		}
		if got, _ := s.Find(ctx, store.Filter{EnvID: ptr(uuid.New())}); len(got) != 0 {
			t.Fatalf("unknown environment: %v", got)
		}
	})

	t.Run("find for path compares canonical patterns and skips the excluded policy", func(t *testing.T) {
		got, err := s.FindForPath(ctx, []uuid.UUID{fx.Envs[1].ID}, "a/**/", nil)
		if err != nil || got == nil || got.ID() != older.ID {
			t.Fatalf("for path: %v %v", got, err)
		}
		if got, _ := s.FindForPath(ctx, []uuid.UUID{fx.Envs[1].ID}, "/a/**", &older.ID); got != nil {
			t.Fatalf("excluded policy returned: %v", got.ID())
		}
		if got, _ := s.FindForPath(ctx, []uuid.UUID{fx.Envs[0].ID}, "/b", nil); got != nil {
			t.Fatal("/b is not governed in the first environment")
		}
	})

	t.Run("count and replace placements", func(t *testing.T) {
		counts, err := s.CountPoliciesByEnvIDs(ctx, []uuid.UUID{fx.Envs[0].ID, fx.Envs[1].ID})
		if err != nil || counts[fx.Envs[0].ID] != 1 || counts[fx.Envs[1].ID] != 2 {
			t.Fatalf("counts %v %v", counts, err)
		}
		if err := s.ReplacePlacements(ctx, newer.ID, []store.Placement{{EnvID: fx.Envs[0].ID, SecretPath: "/c"}}); err != nil {
			t.Fatal(err)
		}
		got, _ := s.Find(ctx, store.Filter{PolicyID: ptr(newer.ID.String())})
		if len(got) != 1 || got[0].SecretPath() != "/c" || got[0].Environment().ID != fx.Envs[0].ID || got[0].Environment().Slug != fx.Envs[0].Slug {
			t.Fatalf("replaced: %+v", got)
		}
	})
}
