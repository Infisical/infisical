package service

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

func TestListImpervaSites_PaginatesAndMaps(t *testing.T) {
	lookups, connector := newFixedHostTestLookups(t, models.AppImperva, func(w http.ResponseWriter, req *http.Request) {
		assert.Equal(t, "api.imperva.com", req.Host)
		assert.Equal(t, "/sites-mgmt/v3/sites", req.URL.Path)
		assert.Equal(t, "test-id", req.Header.Get("X-Api-Id"))
		assert.Equal(t, "test-key", req.Header.Get("X-Api-Key"))
		assert.Equal(t, "100", req.URL.Query().Get("size"))
		assert.Equal(t, "account", req.URL.Query().Get("caid"))
		switch req.URL.Query().Get("page") {
		case "0":
			_, _ = w.Write([]byte(`{"data":[{"id":0},{"name":"skip"}],"meta":{"totalPages":2}}`))
		case "1":
			_, _ = w.Write([]byte(`{"data":[{"id":123,"name":"site","siteStatus":"active"}],"meta":{"totalPages":2}}`))
		default:
			t.Error("unexpected page")
		}
	}, map[string]any{"apiId": "test-id", "apiKey": "test-key", "accountId": "account"})
	sites, err := lookups.ListImpervaSites(t.Context(), &auth.Identity{}, connector.connection.ID)
	require.NoError(t, err)
	active := "active"
	require.Equal(t, []ImpervaSite{{ID: "0", Name: "0"}, {ID: "123", Name: "site", Status: &active}}, sites)
}

func TestListImpervaSites_EmptyAndRejected(t *testing.T) {
	for _, tc := range []struct {
		status        int
		body, message string
	}{
		{http.StatusOK, `{}`, ""},
		{http.StatusUnauthorized, `{"errMsg":"Unauthorized request for account: 9999999"}`, "Unauthorized request for account: 9999999. " + impervaAuthGuidance},
		{http.StatusForbidden, `{}`, "Imperva rejected the API ID or API key. " + impervaAuthGuidance},
		{http.StatusNotFound, `{"res_message":"Unknown/unauthorized site_id"}`, "Unknown/unauthorized site_id"},
		{http.StatusNotFound, `{}`, "Imperva could not find the website. Check the website ID, and set the account ID on the connection if the website belongs to a sub-account"},
		{http.StatusBadRequest, `{"errors":[{"title":"Bad Request","detail":"size must be one of [10, 25, 50, 100]"}]}`, "Bad Request: size must be one of [10, 25, 50, 100]"},
		{http.StatusTooManyRequests, `{}`, "Imperva rate limited the request, try again shortly"},
	} {
		t.Run(fmt.Sprintf("%d_%s", tc.status, tc.body), func(t *testing.T) {
			lookups, connector := newFixedHostTestLookups(t, models.AppImperva, func(w http.ResponseWriter, req *http.Request) {
				assert.False(t, req.URL.Query().Has("caid"))
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}, map[string]any{})
			sites, err := lookups.ListImpervaSites(t.Context(), &auth.Identity{}, connector.connection.ID)
			if tc.message == "" {
				require.NoError(t, err)
				require.Equal(t, []ImpervaSite{}, sites)
			} else {
				requireBadRequest(t, err, "Unable to list Imperva websites: "+tc.message)
				require.Empty(t, connector.saved)
			}
		})
	}
}
