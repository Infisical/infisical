package scimdirectorytest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
)

func TestFakeStoreContract(t *testing.T) {
	f := Fixtures{
		Org: uuid.New(), OtherOrg: uuid.New(), Aliased: uuid.New(), Plain: uuid.New(),
		AliasedExternalID: "idp-ada", Engineers: uuid.New(), Empty: uuid.New(),
	}
	fake := NewFakeStore()
	fake.AddMember(f.Org, &models.Member{MembershipID: f.Aliased, Username: "ada@example.com", ExternalID: &f.AliasedExternalID, IsActive: true})
	fake.AddMember(f.Org, &models.Member{MembershipID: f.Plain, Username: "bob@example.com", IsActive: true})
	fake.AddGroup(f.Org, &models.Group{ID: f.Engineers, Name: "Engineers"},
		models.GroupMember{MembershipID: f.Aliased}, models.GroupMember{MembershipID: f.Plain})
	fake.AddGroup(f.Org, &models.Group{ID: f.Empty, Name: "Empty"})
	RunStoreContract(t, fake, f)
}
