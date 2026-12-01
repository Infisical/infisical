package incidentio_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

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

func TestListScheduleEntries(t *testing.T) {
	t.Parallel()

	type entries struct {
		ScheduleEntries struct {
			Final []struct {
				User struct {
					Email string `json:"email"`
				} `json:"user"`
			} `json:"final"`
		} `json:"schedule_entries"`
	}
	now := time.Now().UTC().Truncate(time.Second)
	window := func(at time.Time) string {
		return "entry_window_start=" + url.QueryEscape(at.Format(time.RFC3339)) +
			"&entry_window_end=" + url.QueryEscape(at.Add(time.Minute).Format(time.RFC3339))
	}

	t.Run("should answer only the shifts of the schedule asked for that overlap the window", func(t *testing.T) {
		t.Parallel()

		// Setup
		fake := incidentio.Service.New(fakenet.Emitter{})
		raw, err := json.Marshal(incidentio.Shifts(
			incidentio.Shift{ScheduleID: "s1", UserEmail: "on@example.com", StartAt: now.Add(-time.Hour), EndAt: now.Add(time.Hour)},
			incidentio.Shift{ScheduleID: "s1", UserEmail: "later@example.com", StartAt: now.Add(2 * time.Hour), EndAt: now.Add(3 * time.Hour)},
			incidentio.Shift{ScheduleID: "s2", UserEmail: "other@example.com", StartAt: now.Add(-time.Hour), EndAt: now.Add(time.Hour)},
		))
		require.NoError(t, err)
		require.NoError(t, fake.Seed(raw))

		// Action
		rec := httptest.NewRecorder()
		fake.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet,
			"/v2/schedule_entries?schedule_id=s1&"+window(now), nil))

		// Assert
		require.Equalf(t, http.StatusOK, rec.Code, "list: %s", rec.Body)
		var got entries
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
		require.Len(t, got.ScheduleEntries.Final, 1)
		require.Equal(t, "on@example.com", got.ScheduleEntries.Final[0].User.Email)
	})

	t.Run("should refuse a request without a schedule", func(t *testing.T) {
		t.Parallel()

		// Action
		rec := httptest.NewRecorder()
		incidentio.Service.New(fakenet.Emitter{}).ServeHTTP(rec,
			httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/v2/schedule_entries?"+window(now), nil))

		// Assert
		require.Equal(t, http.StatusUnprocessableEntity, rec.Code)
	})
}
