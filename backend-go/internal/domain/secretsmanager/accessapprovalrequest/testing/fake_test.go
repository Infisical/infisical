package accessapprovalrequesttest_test

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
	accessapprovalrequesttest "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := accessapprovalrequesttest.NewFakeStore()
	users := [2]models.User{{ID: uuid.NewString(), Username: "jane"}, {ID: uuid.NewString(), Username: "john"}}
	for _, u := range users {
		fake.AddUser(u)
	}
	accessapprovalrequesttest.RunStoreContract(t, fake, accessapprovalrequesttest.Fixtures{
		ProjectID: uuid.NewString(), OrgID: uuid.NewString(), PolicyID: uuid.NewString(), Users: users, GroupID: uuid.NewString(),
		SeedRequest:   func(_ context.Context, r models.Request) error { fake.Seed(r); return nil },
		SeedGrant:     func(_ context.Context, _ string, g models.Grant) error { fake.AddGrant(g); return nil },
		SeedApproval:  func(_ context.Context, a models.Approval) error { fake.AddApproval(a); return nil },
		SeedPrivilege: func(_ context.Context, p models.Privilege) error { fake.AddPrivilege(p); return nil },
		SeedGroupMember: func(_ context.Context, m models.GroupMember) error {
			fake.AddGroupMember(m)
			return nil
		},
		SeedOrgMembership: func(_ context.Context, orgID string, m models.OrgMembership) error {
			fake.AddOrgMembership(orgID, m)
			return nil
		},
	})
}
