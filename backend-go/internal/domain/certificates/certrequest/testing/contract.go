package certrequesttest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certrequest/models"
	"github.com/infisical/api/internal/domain/certificates/certrequest/store"
)

type Fixture struct {
	ProjectID string
	// AddMetadata attaches a metadata entry to a request.
	AddMetadata func(t *testing.T, id uuid.UUID, key, value string)
}

func ptr[T any](v T) *T { return &v }

func create(t *testing.T, s store.Store, r models.Request) *models.Request {
	t.Helper()
	if err := s.Create(t.Context(), &r); err != nil {
		t.Fatalf("create: %v", err)
	}
	return &r
}

func RunStoreContract(t *testing.T, s store.Store, newFixture func(t *testing.T) Fixture) {
	t.Helper()
	base := time.Now().UTC().Truncate(time.Millisecond)

	t.Run("create then find by id", func(t *testing.T) {
		fx := newFixture(t)
		pathLength := 2
		r := create(t, s, models.Request{
			Status: models.StatusPendingValidation, ProjectID: fx.ProjectID, CommonName: ptr("example.com"),
			AltNames:         []models.AltName{{Type: "dns_name", Value: "www.example.com"}},
			BasicConstraints: &models.BasicConstraints{IsCA: true, PathLength: &pathLength},
			CustomExtensions: []models.CustomExtension{{OID: "1.2.3.4", Critical: true, Value: "DAVoZWxsbw=="}},
			DomainComponents: ptr("example,com"), PendingMessage: ptr("waiting"), CreatedAt: base,
		})
		got, err := s.FindByID(t.Context(), r.ID)
		if err != nil || got == nil {
			t.Fatalf("find: %v %v", got, err)
		}
		if got.Status != models.StatusPendingValidation || *got.CommonName != "example.com" || got.AltNames[0].Value != "www.example.com" ||
			!got.BasicConstraints.IsCA || *got.BasicConstraints.PathLength != 2 || got.CustomExtensions[0].OID != "1.2.3.4" ||
			got.Certificate != nil || !got.CreatedAt.Equal(base) {
			t.Fatalf("unexpected request %+v", got)
		}
		missing, err := s.FindByID(t.Context(), uuid.New())
		if err != nil || missing != nil {
			t.Fatalf("missing request: %v %v", missing, err)
		}
	})

	t.Run("fail only from the given statuses", func(t *testing.T) {
		fx := newFixture(t)
		r := create(t, s, models.Request{Status: models.StatusPending, ProjectID: fx.ProjectID, PendingMessage: ptr("waiting")})
		skipped, err := s.FailIfIn(t.Context(), r.ID, []models.Status{models.StatusPendingValidation}, "nope")
		if err != nil || skipped != nil {
			t.Fatalf("fail from another status: %v %v", skipped, err)
		}
		unchanged, _ := s.FindByID(t.Context(), r.ID)
		if unchanged.Status != models.StatusPending || unchanged.ErrorMessage != nil {
			t.Fatalf("request changed: %+v", unchanged)
		}
		failed, err := s.FailIfIn(t.Context(), r.ID, []models.Status{models.StatusPending}, "Cancelled by user")
		if err != nil || failed == nil || failed.Status != models.StatusFailed || *failed.ErrorMessage != "Cancelled by user" || failed.PendingMessage != nil {
			t.Fatalf("fail: %+v %v", failed, err)
		}
	})

	t.Run("list filters, sorts, pages and counts", func(t *testing.T) {
		fx := newFixture(t)
		other := newFixture(t)
		a := create(t, s, models.Request{Status: models.StatusIssued, ProjectID: fx.ProjectID, CommonName: ptr("a.example.com"), CreatedAt: base.Add(-3 * time.Hour)})
		b := create(t, s, models.Request{Status: models.StatusPendingApproval, ProjectID: fx.ProjectID, CommonName: ptr("b.test"),
			AltNames: []models.AltName{{Type: "dns_name", Value: "alt.example.com"}}, CreatedAt: base.Add(-2 * time.Hour)})
		c := create(t, s, models.Request{Status: models.StatusFailed, ProjectID: fx.ProjectID, CommonName: ptr("c_100%.test"), CreatedAt: base.Add(-time.Hour)})
		create(t, s, models.Request{Status: models.StatusIssued, ProjectID: other.ProjectID, CommonName: ptr("a.example.com")})
		fx.AddMetadata(t, c.ID, "team", "pki")

		ids := func(q store.ListQuery) []uuid.UUID {
			t.Helper()
			if q.Limit == 0 {
				q.Limit = 20
			}
			rows, err := s.List(t.Context(), q)
			if err != nil {
				t.Fatalf("list: %v", err)
			}
			n, err := s.Count(t.Context(), store.ListQuery{ProjectID: q.ProjectID, Search: q.Search, Status: q.Status, Metadata: q.Metadata, FromDate: q.FromDate})
			if err != nil {
				t.Fatalf("count: %v", err)
			}
			if q.Offset == 0 && q.Limit >= 20 && n != len(rows) {
				t.Fatalf("count %d for %d rows", n, len(rows))
			}
			out := make([]uuid.UUID, len(rows))
			for i, r := range rows {
				out[i] = r.ID
			}
			return out
		}
		expect := func(name string, got []uuid.UUID, want ...uuid.UUID) {
			t.Helper()
			if len(got) != len(want) {
				t.Fatalf("%s: got %v want %v", name, got, want)
			}
			for i := range got {
				if got[i] != want[i] {
					t.Fatalf("%s: got %v want %v", name, got, want)
				}
			}
		}
		expect("newest first", ids(store.ListQuery{ProjectID: fx.ProjectID}), c.ID, b.ID, a.ID)
		expect("oldest first", ids(store.ListQuery{ProjectID: fx.ProjectID, Ascending: true}), a.ID, b.ID, c.ID)
		expect("by common name", ids(store.ListQuery{ProjectID: fx.ProjectID, SortBy: store.SortCommonName, Ascending: true}), a.ID, b.ID, c.ID)
		expect("search alt names", ids(store.ListQuery{ProjectID: fx.ProjectID, Search: "example.com"}), b.ID, a.ID)
		expect("search is literal", ids(store.ListQuery{ProjectID: fx.ProjectID, Search: "_100%"}), c.ID)
		expect("pending covers approval", ids(store.ListQuery{ProjectID: fx.ProjectID, Status: ptr(models.StatusPending)}), b.ID)
		expect("metadata", ids(store.ListQuery{ProjectID: fx.ProjectID, Metadata: []store.MetadataFilter{{Key: "team", Value: ptr("pki")}}}), c.ID)
		expect("metadata value mismatch", ids(store.ListQuery{ProjectID: fx.ProjectID, Metadata: []store.MetadataFilter{{Key: "team", Value: ptr("x")}}}))
		from := base.Add(-90 * time.Minute)
		expect("from date", ids(store.ListQuery{ProjectID: fx.ProjectID, FromDate: &from}), c.ID)
		expect("page", ids(store.ListQuery{ProjectID: fx.ProjectID, Offset: 1, Limit: 1}), b.ID)

		metadata, err := s.ListMetadata(t.Context(), c.ID)
		if err != nil || len(metadata) != 1 || metadata[0].Key != "team" || metadata[0].Value != "pki" {
			t.Fatalf("metadata: %v %v", metadata, err)
		}
	})
}
