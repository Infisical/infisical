package certificatetemplatetest_test

import (
	"testing"

	"github.com/google/uuid"

	certificatetemplatetest "github.com/infisical/api/internal/domain/certificates/certificatetemplate/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	s := certificatetemplatetest.NewFakeStore()
	certificatetemplatetest.RunStoreContract(t, s, func(*testing.T) certificatetemplatetest.Fixtures {
		friendly := "Example CA"
		fx := certificatetemplatetest.Fixtures{ProjectID: uuid.NewString(), CAID: uuid.NewString(), CAName: "ca-" + uuid.NewString()[:8], CAFriendlyName: friendly}
		s.AddCA(certificatetemplatetest.CA{ID: fx.CAID, ProjectID: fx.ProjectID, Name: fx.CAName, FriendlyName: &friendly})
		return fx
	})
}
