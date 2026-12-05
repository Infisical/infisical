package anthropic_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/anthropic"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/stretchr/testify/require"
)

func TestListModels(t *testing.T) {
	t.Parallel()

	type page struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
		HasMore bool   `json:"has_more"`
		LastID  string `json:"last_id"`
	}
	list := func(t *testing.T, fake http.Handler, query string) page {
		t.Helper()
		rec := httptest.NewRecorder()
		fake.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/v1/models?"+query, nil))
		require.Equalf(t, http.StatusOK, rec.Code, "list: %s", rec.Body)
		var p page
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &p))
		return p
	}

	t.Run("should list the default model when nothing is seeded", func(t *testing.T) {
		t.Parallel()

		// Action
		p := list(t, anthropic.Service.New(fakenet.Emitter{}), "limit=1000")

		// Assert
		require.Len(t, p.Data, 1)
		require.Equal(t, anthropic.DefaultModel.ID, p.Data[0].ID)
		require.False(t, p.HasMore)
	})

	t.Run("should page through seeded models by cursor", func(t *testing.T) {
		t.Parallel()

		// Setup
		fake := anthropic.Service.New(fakenet.Emitter{})
		raw, err := json.Marshal(anthropic.Workspace{Models: []anthropic.Model{{ID: "m1"}, {ID: "m2"}, {ID: "m3"}}})
		require.NoError(t, err)
		require.NoError(t, fake.Seed(raw))

		// Action
		first := list(t, fake, "limit=2")
		second := list(t, fake, "limit=2&after_id="+first.LastID)

		// Assert
		require.True(t, first.HasMore)
		require.Equal(t, "m2", first.LastID)
		require.Len(t, second.Data, 1)
		require.Equal(t, "m3", second.Data[0].ID)
		require.False(t, second.HasMore)
	})
}
