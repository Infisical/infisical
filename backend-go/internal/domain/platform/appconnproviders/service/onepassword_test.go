package service

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

func TestListOnePasswordVaults(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   string
		want   []OnePasswordVault
	}{
		{"success", http.StatusOK, `[{"id":"123","name":"Example","type":"USER_CREATED","items":2,"attributeVersion":3,"contentVersion":4,"createdAt":"2027-01-02","updatedAt":"2027-01-03"}]`, []OnePasswordVault{{ID: "123", Name: "Example", Type: "USER_CREATED", Items: 2, AttributeVersion: 3, ContentVersion: 4, CreatedAt: "2027-01-02", UpdatedAt: "2027-01-03"}}},
		{"empty", http.StatusOK, "[]", []OnePasswordVault{}},
		{"upstream failure", http.StatusForbidden, "", []OnePasswordVault{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			token := uuid.NewString()
			lookups, connector := newFixedHostTestLookups(t, models.AppOnePass, func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/v1/vaults" || r.Header.Get("Authorization") != "Bearer "+token || r.Header.Get("Accept") != "application/json" {
					t.Error("unexpected lookup request")
				}
				w.WriteHeader(tc.status)
				_, _ = fmt.Fprint(w, tc.body)
			}, map[string]any{"instanceUrl": "https://provider.example/", "apiToken": token})
			got, err := lookups.ListOnePasswordVaults(t.Context(), &auth.Identity{}, uuid.New())
			require.NoError(t, err)
			require.Equal(t, tc.want, got)
			connector.err = errutil.NotFound("connection not found")
			_, err = lookups.ListOnePasswordVaults(t.Context(), &auth.Identity{}, uuid.New())
			require.ErrorIs(t, err, connector.err)
		})
	}
}
