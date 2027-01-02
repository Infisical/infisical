package certmanagerinstancetest_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/models"
	certmanagerinstancetest "github.com/infisical/api/internal/domain/certificates/certmanagerinstance/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	s := certmanagerinstancetest.NewFakeStore()
	certmanagerinstancetest.RunStoreContract(t, s, func(t *testing.T) certmanagerinstancetest.Fixture {
		t.Helper()
		org, otherOrg := uuid.New(), uuid.New()
		s.AddOrg(org, nil)
		s.AddOrg(otherOrg, nil)
		fx := certmanagerinstancetest.Fixture{OrgID: org, OtherTypeProject: uuid.NewString(), OtherOrgProjectID: uuid.NewString()}
		for _, name := range []string{"one", "two"} {
			p := models.Project{ID: uuid.NewString(), Name: name, Slug: name, CreatedAt: time.Now()}
			s.AddProject(org, p)
			fx.CertManager = append(fx.CertManager, p)
		}
		s.AddProject(otherOrg, models.Project{ID: fx.OtherOrgProjectID, Name: "other", Slug: "other", CreatedAt: time.Now()})
		return fx
	})
}
