package accounttest_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
	accounttest "github.com/infisical/api/internal/domain/pam/account/testing"
	"github.com/infisical/api/internal/domain/pam/accounttype"
)

func TestFakeStore_Contract(t *testing.T) {
	s := accounttest.NewFakeStore()
	accounttest.RunStoreContract(t, s, func(t *testing.T, typ accounttype.Type) accounttest.TemplateRef {
		ref := accounttest.TemplateRef{ProjectID: uuid.NewString(), ID: uuid.New(), Type: typ, Name: "tpl-" + uuid.NewString()[:8]}
		s.AddTemplate(ref.ID, &models.Template{Type: typ, Name: ref.Name})
		return ref
	})
}
