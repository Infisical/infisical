package accesscontroltest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// PrivilegeFixtures creates who holds privileges and where.
type PrivilegeFixtures interface {
	NewOrg() uuid.UUID
	NewProject(orgID uuid.UUID) string
	NewUser() uuid.UUID
	NewIdentity(orgID uuid.UUID, name string) uuid.UUID
}

// RunPrivilegesContract is what every store.Privileges must do. Approval links are not covered: the
// rows behind them belong to Approvals.
func RunPrivilegesContract(t *testing.T, s store.Privileges, fx PrivilegeFixtures) {
	t.Helper()
	ctx := t.Context()
	rules := []casl.Rule{{Action: casl.StringList{"read"}, Subject: casl.StringList{"secrets"}, ActionIsList: true}}
	past := time.Now().Add(-48 * time.Hour)

	insert := func(t *testing.T, project string, holder models.Actor, name string, temporary models.TemporaryInput) *models.Privilege {
		t.Helper()
		privilege, err := models.NewPrivilege(models.NewPrivilegeInput{
			ProjectID: project, Holder: holder, Name: name, Rules: rules, Temporary: temporary,
		}, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		stored, err := s.Insert(ctx, privilege)
		if err != nil {
			t.Fatal(err)
		}
		return stored
	}
	expiredWindow := models.TemporaryInput{IsTemporary: true, Range: "1h", StartsAt: &past}

	t.Run("stores a privilege and finds it for its holder only", func(t *testing.T) {
		org := fx.NewOrg()
		project := fx.NewProject(org)
		user := models.Actor{Kind: models.ActorUser, ID: fx.NewUser()}
		identity := models.Actor{Kind: models.ActorIdentity, ID: fx.NewIdentity(org, "ci")}
		mine := insert(t, project, user, "mine", models.TemporaryInput{})
		theirs := insert(t, project, identity, "theirs", models.TemporaryInput{})

		found, err := s.FindForHolderByID(ctx, project, user, mine.ID(), pgtx.Primary)
		if err != nil || found == nil || found.Holder() != user || found.Name() != "mine" {
			t.Fatalf("got %v, %v", found, err)
		}
		if unpacked, err := found.Rules(); err != nil || len(unpacked) != 1 || unpacked[0].Subject[0] != "secrets" {
			t.Errorf("got %v, %v", unpacked, err)
		}
		if other, _ := s.FindForHolderByID(ctx, project, user, theirs.ID(), pgtx.Primary); other != nil {
			t.Error("expected another holder's privilege not to be found")
		}
		if byName, _ := s.FindForHolderByName(ctx, project, identity, "theirs", false); byName == nil || byName.Holder() != identity {
			t.Errorf("got %v", byName)
		}
		if byID, _ := s.FindByID(ctx, theirs.ID()); byID == nil {
			t.Error("expected to find by id alone")
		}
		if inProject, _ := s.FindByNameInProject(ctx, project, "mine"); inProject == nil || inProject.ID() != mine.ID() {
			t.Errorf("got %v", inProject)
		}
		if missing, err := s.FindByNameInProject(ctx, fx.NewProject(org), "mine"); err != nil || missing != nil {
			t.Errorf("got %v, %v", missing, err)
		}
		listed, _ := s.ListForHolder(ctx, project, user)
		if len(listed) != 1 || listed[0].ID() != mine.ID() {
			t.Errorf("got %d privileges", len(listed))
		}
		withApproval, err := s.ListForHolderWithApproval(ctx, project, user)
		if err != nil || len(withApproval) != 1 || withApproval[0].Approval.IsLinked || len(withApproval[0].Approval.PolicyApproverUserIDs) != 0 {
			t.Errorf("got %+v, %v", withApproval, err)
		}
		if linked, err := s.IsLinkedToAccessApproval(ctx, mine.ID()); err != nil || linked {
			t.Errorf("got %v, %v", linked, err)
		}
	})

	t.Run("leaves expired privileges out of the count and the active holders", func(t *testing.T) {
		org := fx.NewOrg()
		project := fx.NewProject(org)
		active, lapsed := fx.NewUser(), fx.NewUser()
		insert(t, project, models.Actor{Kind: models.ActorUser, ID: active}, "a", models.TemporaryInput{})
		insert(t, project, models.Actor{Kind: models.ActorUser, ID: active}, "b", expiredWindow)
		insert(t, project, models.Actor{Kind: models.ActorUser, ID: lapsed}, "c", expiredWindow)

		if count, err := s.CountForHolder(ctx, project, models.Actor{Kind: models.ActorUser, ID: active}, pgtx.Primary); err != nil || count != 1 {
			t.Errorf("got %d, %v", count, err)
		}
		holders, err := s.FindUserIDsWithActivePrivilege(ctx, project, []uuid.UUID{active, lapsed, fx.NewUser()})
		if err != nil || len(holders) != 1 || !holders[active] {
			t.Errorf("got %v, %v", holders, err)
		}
		if none, err := s.FindUserIDsWithActivePrivilege(ctx, project, nil); err != nil || len(none) != 0 {
			t.Errorf("got %v, %v", none, err)
		}
	})

	t.Run("saves a change and deletes by id", func(t *testing.T) {
		org := fx.NewOrg()
		project := fx.NewProject(org)
		user := models.Actor{Kind: models.ActorUser, ID: fx.NewUser()}
		privilege := insert(t, project, user, "extra", expiredWindow)

		name, permanent := "renamed", false
		if err := privilege.Change(models.PrivilegeChanges{Name: &name, IsTemporary: &permanent, Rules: []casl.Rule{}}); err != nil {
			t.Fatal(err)
		}
		saved, err := s.Save(ctx, privilege)
		if err != nil {
			t.Fatal(err)
		}
		if unpacked, _ := saved.Rules(); saved.Name() != "renamed" || saved.Record().IsTemporary || len(unpacked) != 0 {
			t.Errorf("got %+v", saved.Record())
		}

		deleted, err := s.DeleteByID(ctx, saved.ID())
		if err != nil || deleted == nil || deleted.Name() != "renamed" {
			t.Fatalf("got %v, %v", deleted, err)
		}
		if again, err := s.DeleteByID(ctx, saved.ID()); err != nil || again != nil {
			t.Errorf("expected nothing left to delete, got %v, %v", again, err)
		}
	})

	t.Run("deletes what a holder has in one project and reports the grants behind it", func(t *testing.T) {
		org := fx.NewOrg()
		project, other := fx.NewProject(org), fx.NewProject(org)
		user := models.Actor{Kind: models.ActorUser, ID: fx.NewUser()}
		keeper := models.Actor{Kind: models.ActorUser, ID: fx.NewUser()}
		insert(t, project, user, "a", models.TemporaryInput{})
		insert(t, project, user, "b", models.TemporaryInput{})
		insert(t, other, user, "c", models.TemporaryInput{})
		insert(t, project, keeper, "d", models.TemporaryInput{})

		if none, err := s.DeleteForHolderInScope(ctx, models.ProjectScope(org, project), models.Actor{Kind: models.ActorGroup, ID: user.ID}); err != nil || none.Count != 0 {
			t.Errorf("expected a group to hold none, got %+v, %v", none, err)
		}
		deleted, err := s.DeleteForHolderInScope(ctx, models.ProjectScope(org, project), user)
		if err != nil || deleted.Count != 2 || len(deleted.GrantIDs) != 0 {
			t.Errorf("got %+v, %v", deleted, err)
		}
		if left, _ := s.ListForHolder(ctx, other, user); len(left) != 1 {
			t.Errorf("expected the other project's privilege kept, got %d", len(left))
		}
		if left, _ := s.ListForHolder(ctx, project, keeper); len(left) != 1 {
			t.Errorf("expected the other holder's privilege kept, got %d", len(left))
		}
	})
}
