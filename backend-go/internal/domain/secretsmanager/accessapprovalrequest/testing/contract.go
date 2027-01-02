package accessapprovalrequesttest

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/store"
)

// Fixtures are rows the contract needs: a project of OrgID, a secret-access policy in it, two users (stored as given)
// and a group. The Seed functions write the remaining rows.
type Fixtures struct {
	ProjectID string
	OrgID     string
	PolicyID  string
	Users     [2]models.User
	GroupID   string

	SeedRequest       func(ctx context.Context, r models.Request) error
	SeedGrant         func(ctx context.Context, projectID string, g models.Grant) error
	SeedApproval      func(ctx context.Context, a models.Approval) error
	SeedPrivilege     func(ctx context.Context, p models.Privilege) error
	SeedGroupMember   func(ctx context.Context, m models.GroupMember) error
	SeedOrgMembership func(ctx context.Context, orgID string, m models.OrgMembership) error
}

func ptr[T any](v T) *T { return &v }

func payload(env string) json.RawMessage {
	return json.RawMessage(`{"version":1,"requestData":{"permissions":[["read","secrets",{"environment":"` + env +
		`","secretPath":{"$glob":"/"}}]],"isTemporary":false,"temporaryRange":null}}`)
}

func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := context.Background()
	base := time.Now().Add(-time.Hour).Truncate(time.Millisecond)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	userA, userB := fx.Users[0].ID, fx.Users[1].ID
	newRequest := func(requester, env, status string, offset time.Duration, expires *time.Time) models.Request {
		return models.Request{ID: uuid.NewString(), ProjectID: fx.ProjectID, OrganizationID: fx.OrgID, PolicyID: &fx.PolicyID,
			RequesterID: &requester, RequesterName: "n", RequesterEmail: "e", Status: status, Justification: ptr("why"),
			CurrentStep: 1, RequestData: payload(env), ExpiresAt: expires, CreatedAt: base.Add(offset), UpdatedAt: base.Add(offset)}
	}
	past := base.Add(-time.Minute)
	first := newRequest(userA, "dev", "pending", 0, nil)
	second := newRequest(userB, "prod", "approved", time.Minute, nil)
	expired := newRequest(userA, "dev", "pending", 2*time.Minute, &past)
	for _, r := range []models.Request{first, second, expired} {
		must(fx.SeedRequest(ctx, r))
	}

	t.Run("Find filters and orders newest first", func(t *testing.T) {
		all, err := s.Find(ctx, store.Filter{ProjectID: fx.ProjectID})
		must(err)
		if len(all) != 3 || all[0].ID != expired.ID || all[2].ID != first.ID {
			t.Fatalf("got %+v", all)
		}
		if string(all[2].RequestData) == "" || all[2].Justification == nil || *all[2].Justification != "why" {
			t.Fatalf("fields not read: %+v", all[2])
		}
		byUser, err := s.Find(ctx, store.Filter{ProjectID: fx.ProjectID, RequesterID: &userB})
		must(err)
		if len(byUser) != 1 || byUser[0].ID != second.ID {
			t.Fatalf("requester filter: %+v", byUser)
		}
		byEnv, err := s.Find(ctx, store.Filter{ProjectID: fx.ProjectID, EnvSlug: ptr("dev")})
		must(err)
		if len(byEnv) != 2 {
			t.Fatalf("env filter: %d", len(byEnv))
		}
		other := uuid.NewString()
		none, err := s.Find(ctx, store.Filter{ProjectID: fx.ProjectID, PolicyID: &other})
		must(err)
		if len(none) != 0 {
			t.Fatalf("policy filter: %d", len(none))
		}
	})

	t.Run("FindPending skips expired and closed requests", func(t *testing.T) {
		pending, err := s.FindPending(ctx, fx.PolicyID, userA)
		must(err)
		if len(pending) != 1 || pending[0].ID != first.ID {
			t.Fatalf("got %+v", pending)
		}
	})

	grantOld := models.Grant{ID: uuid.NewString(), RequestID: &second.ID, Status: "revoked", CreatedAt: ptr(base),
		RevokedByUserID: &userA, RevokedAt: ptr(base.Add(time.Second))}
	grantNew := models.Grant{ID: uuid.NewString(), RequestID: &second.ID, Status: "active", CreatedAt: ptr(base.Add(time.Minute)),
		IsBreakGlass: true, BypassReason: ptr("incident 42")}
	must(fx.SeedGrant(ctx, fx.ProjectID, grantOld))
	must(fx.SeedGrant(ctx, fx.ProjectID, grantNew))
	privilege := models.Privilege{ID: uuid.NewString(), GrantID: grantNew.ID, ActorUserID: &userB, ProjectID: &fx.ProjectID,
		IsTemporary: true, TemporaryMode: ptr("relative"), TemporaryRange: ptr("1h"), TemporaryAccessStartTime: ptr(base),
		TemporaryAccessEndTime: ptr(base.Add(time.Hour)), Permissions: json.RawMessage(`[]`)}
	must(fx.SeedPrivilege(ctx, privilege))

	t.Run("FindByID attaches the latest grant and its privilege", func(t *testing.T) {
		got, err := s.FindByID(ctx, second.ID)
		must(err)
		if got == nil || got.Grant == nil || got.Grant.ID != grantNew.ID || !got.Grant.IsBreakGlass || got.PrivilegeID == nil || *got.PrivilegeID != privilege.ID {
			t.Fatalf("got %+v", got)
		}
		plain, err := s.FindByID(ctx, first.ID)
		must(err)
		if plain == nil || plain.Grant != nil || plain.PrivilegeID != nil {
			t.Fatalf("got %+v", plain)
		}
		missing, err := s.FindByID(ctx, uuid.NewString())
		if err != nil || missing != nil {
			t.Fatalf("missing: %v %v", missing, err)
		}
	})

	t.Run("GrantsByRequestIDs newest first", func(t *testing.T) {
		grants, err := s.GrantsByRequestIDs(ctx, []string{second.ID, first.ID})
		must(err)
		if len(grants) != 2 || grants[0].ID != grantNew.ID || grants[1].RevokedByUserID == nil {
			t.Fatalf("got %+v", grants)
		}
	})

	t.Run("PrivilegesByGrantIDs", func(t *testing.T) {
		got, err := s.PrivilegesByGrantIDs(ctx, []string{grantNew.ID, grantOld.ID})
		must(err)
		if len(got) != 1 || got[0].TemporaryRange == nil || *got[0].TemporaryRange != "1h" || got[0].TemporaryAccessEndTime == nil {
			t.Fatalf("got %+v", got)
		}
	})

	must(fx.SeedApproval(ctx, models.Approval{RequestID: second.ID, ApproverUserID: userB, Decision: "rejected", CreatedAt: ptr(base.Add(2 * time.Second))}))
	must(fx.SeedApproval(ctx, models.Approval{RequestID: second.ID, ApproverUserID: userA, Decision: "approved", CreatedAt: ptr(base.Add(time.Second))}))

	t.Run("ApprovalsByRequestIDs oldest first", func(t *testing.T) {
		got, err := s.ApprovalsByRequestIDs(ctx, []string{second.ID})
		must(err)
		if len(got) != 2 || got[0].ApproverUserID != userA || got[1].Decision != "rejected" || got[0].RequestID != second.ID {
			t.Fatalf("got %+v", got)
		}
	})

	must(fx.SeedGroupMember(ctx, models.GroupMember{GroupID: fx.GroupID, UserID: userA}))
	must(fx.SeedOrgMembership(ctx, fx.OrgID, models.OrgMembership{UserID: userA, IsActive: false}))

	t.Run("users, group members and org memberships", func(t *testing.T) {
		members, err := s.GroupMembers(ctx, []string{fx.GroupID})
		must(err)
		if len(members) != 1 || members[0].UserID != userA {
			t.Fatalf("members %+v", members)
		}
		users, err := s.UsersByIDs(ctx, []string{userA, userB})
		must(err)
		if len(users) != 2 {
			t.Fatalf("users %+v", users)
		}
		for _, u := range users {
			if u.ID == userA && u.Username != fx.Users[0].Username {
				t.Fatalf("user %+v", u)
			}
		}
		memberships, err := s.OrgMemberships(ctx, fx.OrgID, []string{userA, userB})
		must(err)
		if len(memberships) != 1 || memberships[0].IsActive {
			t.Fatalf("memberships %+v", memberships)
		}
	})
}
