package certauthoritytest_test

import (
	"testing"

	"github.com/google/uuid"

	certauthoritytest "github.com/infisical/api/internal/domain/certificates/certauthority/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := certauthoritytest.NewFakeStore()
	certauthoritytest.RunStoreContract(t, fake, func(*testing.T) certauthoritytest.Fixture {
		fx := certauthoritytest.Fixture{ProjectID: uuid.NewString(), OrgID: uuid.New(), AppConnectionID: uuid.New()}
		fake.ProjectOrgs[fx.ProjectID] = fx.OrgID
		return fx
	})
}
