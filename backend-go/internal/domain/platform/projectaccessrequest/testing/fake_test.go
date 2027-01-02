package projectaccessrequesttest_test

import (
	"testing"

	"github.com/google/uuid"

	projectaccessrequesttest "github.com/infisical/api/internal/domain/platform/projectaccessrequest/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	s := projectaccessrequesttest.NewFakeStore()
	projectaccessrequesttest.RunStoreContract(t, s, func(*testing.T) projectaccessrequesttest.Fixture {
		f := projectaccessrequesttest.Fixture{ProjectID: uuid.NewString(), OrgID: uuid.New(), UserID: uuid.New()}
		s.SetProjectOrg(f.ProjectID, f.OrgID)
		return f
	})
}
