package service

import (
	"encoding/json"
	"net/http"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
)

func TestValidateCredentials(t *testing.T) {
	key := uuid.NewString()
	var calls atomic.Int32
	lookups, _ := newFixedHostTestLookups(t, models.AppOpenAI, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/organization/admin_api_keys" || r.URL.Query().Get("limit") != "1" || r.Header.Get("Authorization") != "Bearer "+key {
			t.Errorf("unexpected validation path %q or bearer header", r.URL.RequestURI())
		}
		if calls.Add(1) == 1 {
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusForbidden)
	}, nil)
	raw, err := json.Marshal(" " + key + " ")
	require.NoError(t, err)
	fields := map[string]json.RawMessage{"apiKey": raw}
	_, err = lookups.ValidateCredentials(t.Context(), models.AppOpenAI, "api-key", nil)
	require.ErrorContains(t, err, "API Key required")
	correct, err := lookups.ValidateCredentials(t.Context(), models.AppOpenAI, "api-key", fields)
	require.NoError(t, err)
	require.JSONEq(t, `{"apiKey":"`+key+`"}`, string(correct))
	_, err = lookups.ValidateCredentials(t.Context(), models.AppOpenAI, "api-key", fields)
	require.ErrorContains(t, err, "invalid API key or insufficient permissions")
	_, err = lookups.ValidateCredentials(t.Context(), models.AppLDAP, "simple-bind", nil)
	require.ErrorContains(t, err, "Credential validation for LDAP requires a LDAP driver")
}
