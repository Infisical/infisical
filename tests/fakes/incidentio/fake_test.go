package incidentio_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/incidentio"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/stretchr/testify/require"
)

func TestListSchedules(t *testing.T) {
	t.Parallel()

	type page struct {
		Schedules      []incidentio.Schedule `json:"schedules"`
		PaginationMeta struct {
			After string `json:"after"`
		} `json:"pagination_meta"`
	}
	list := func(t *testing.T, fake http.Handler, query string) page {
		t.Helper()
		rec := httptest.NewRecorder()
		fake.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/v2/schedules?"+query, nil))
		require.Equalf(t, http.StatusOK, rec.Code, "list: %s", rec.Body)
		var p page
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &p))
		return p
	}

	t.Run("should page through every schedule by cursor", func(t *testing.T) {
		t.Parallel()

		// Setup
		fake := incidentio.Service.New(fakenet.Emitter{})
		raw, err := json.Marshal(incidentio.Schedules(
			incidentio.Schedule{ID: "s1", Name: "Primary"},
			incidentio.Schedule{ID: "s2", Name: "Secondary"},
			incidentio.Schedule{ID: "s3", Name: "Escalation"},
		))
		require.NoError(t, err)
		require.NoError(t, fake.Seed(raw))

		// Action
		first := list(t, fake, "page_size=2")
		second := list(t, fake, "page_size=2&after="+first.PaginationMeta.After)

		// Assert
		require.Equal(t, []string{"s1", "s2"}, []string{first.Schedules[0].ID, first.Schedules[1].ID})
		require.Equal(t, "s2", first.PaginationMeta.After)
		require.Equal(t, []incidentio.Schedule{{ID: "s3", Name: "Escalation"}}, second.Schedules)
		require.Empty(t, second.PaginationMeta.After)
	})

	t.Run("should answer an empty page when nothing is seeded", func(t *testing.T) {
		t.Parallel()

		// Action
		p := list(t, incidentio.Service.New(fakenet.Emitter{}), "page_size=1")

		// Assert
		require.Empty(t, p.Schedules)
		require.Empty(t, p.PaginationMeta.After)
	})
}
