package models_test

import (
	"encoding/json"
	"testing"

	"github.com/infisical/api/internal/domain/pam/account/models"
	"github.com/infisical/api/internal/domain/pam/accounttype"
)

func TestTypeMetadata_CoversKnownTypes(t *testing.T) {
	for _, raw := range models.TypeMetadata() {
		var m struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatal(err)
		}
		if _, ok := accounttype.Parse(m.Type); !ok {
			t.Fatalf("metadata lists unknown account type %q", m.Type)
		}
	}
}
