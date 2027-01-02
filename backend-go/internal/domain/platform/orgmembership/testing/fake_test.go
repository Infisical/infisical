package orgmembershiptest

import (
	"testing"

	"github.com/google/uuid"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/orgmembership/models"
)

func TestFakeContract(t *testing.T) {
	org, group, id, user := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	f := &FakeStore{User: &models.UserView{ID: user}, Link: ac.RestoreMembership(ac.MembershipRecord{ID: id, Scope: ac.OrgScope(org), Actor: ac.Actor{ID: group, Kind: ac.ActorGroup}})}
	RunStoreContract(t, f, org, group, id, user)
}

func TestFakeGroupMembershipContract(t *testing.T) {
	f := &FakeStore{}
	fx := NewGroupMembershipFixture()
	fx.Seed(f)
	RunGroupMembershipContract(t, f, fx)
}
