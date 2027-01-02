package pkialerttest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkialert/models"
	"github.com/infisical/api/internal/domain/certificates/pkialert/store"
)

func ptr[T any](v T) *T { return &v }

// NewAlert returns a stored alert record with one email channel.
func NewAlert(project, name string, event models.EventType, createdAt time.Time) models.Record {
	id := uuid.New()
	return models.Record{
		ID: id, ProjectID: project, Name: name, EventType: event, AlertBefore: ptr("30d"), Enabled: ptr(true),
		Filters: []models.FilterRule{{Field: models.FieldCommonName, Operator: models.OpContains, Value: models.FilterValue{Str: ptr("example")}}},
		Channels: []models.Channel{{
			ID: uuid.New(), AlertID: id, Type: models.ChannelEmail, PlainConfig: []byte(`{"recipients":["a@example.com"]}`),
			Enabled: true, CreatedAt: createdAt, UpdatedAt: createdAt,
		}},
		CreatedAt: createdAt, UpdatedAt: createdAt,
	}
}

// NewCertificate returns a live certificate fixture expiring after ttl.
func NewCertificate(project, commonName string, ttl time.Duration) Certificate {
	now := time.Now().UTC().Truncate(time.Millisecond)
	return Certificate{
		ID: uuid.New(), ProjectID: project, CommonName: commonName, SerialNumber: uuid.NewString()[:16],
		NotBefore: now.Add(-time.Hour), NotAfter: now.Add(ttl), Status: "active",
	}
}

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, seed Seeder) {
	t.Helper()
	ctx := t.Context()
	base := time.Now().UTC().Truncate(time.Millisecond)

	t.Run("find by id returns nil when absent", func(t *testing.T) {
		got, err := s.FindByID(ctx, uuid.New())
		if err != nil || got != nil {
			t.Fatalf("got %v, %v", got, err)
		}
	})

	t.Run("find by id returns channels and filters", func(t *testing.T) {
		project := seed.NewProject(t)
		rec := NewAlert(project, "expiring", models.EventExpiration, base)
		seed.AddAlert(t, rec)
		got, err := s.FindByID(ctx, rec.ID)
		if err != nil || got == nil {
			t.Fatalf("got %v, %v", got, err)
		}
		if got.Name() != "expiring" || got.ProjectID() != project || len(got.Channels()) != 1 || len(got.Filters()) != 1 {
			t.Fatalf("unexpected alert: %+v", got.Record())
		}
		ch := got.Channels()[0]
		if ch.Type != models.ChannelEmail || string(ch.PlainConfig) == "" || !ch.Enabled {
			t.Fatalf("unexpected channel: %+v", ch)
		}
		if f := got.Filters()[0]; f.Field != models.FieldCommonName || f.Value.Str == nil || *f.Value.Str != "example" {
			t.Fatalf("unexpected filter: %+v", f)
		}
	})

	t.Run("list filters, orders newest first and pages", func(t *testing.T) {
		project := seed.NewProject(t)
		older := NewAlert(project, "alpha-old", models.EventExpiration, base.Add(-time.Hour))
		newer := NewAlert(project, "alpha-new", models.EventExpiration, base)
		disabled := NewAlert(project, "beta", models.EventRenewal, base.Add(-2*time.Hour))
		disabled.Enabled = ptr(false)
		for _, rec := range []models.Record{older, newer, disabled} {
			seed.AddAlert(t, rec)
		}
		seed.AddAlert(t, NewAlert(seed.NewProject(t), "alpha-elsewhere", models.EventExpiration, base))

		all, total, err := s.List(ctx, store.ListFilter{ProjectID: project, Limit: 20})
		if err != nil || total != 3 || len(all) != 3 || all[0].ID() != newer.ID || all[2].ID() != disabled.ID {
			t.Fatalf("list all: total=%d err=%v", total, err)
		}
		search, total, err := s.List(ctx, store.ListFilter{ProjectID: project, Search: ptr("ALPHA"), Limit: 1, Offset: 1})
		if err != nil || total != 2 || len(search) != 1 || search[0].ID() != older.ID {
			t.Fatalf("search page: total=%d err=%v", total, err)
		}
		off, total, err := s.List(ctx, store.ListFilter{ProjectID: project, Enabled: ptr(false), Limit: 20})
		if err != nil || total != 1 || off[0].ID() != disabled.ID {
			t.Fatalf("enabled filter: total=%d err=%v", total, err)
		}
		renewal := models.EventRenewal
		byType, total, err := s.List(ctx, store.ListFilter{ProjectID: project, EventType: &renewal, Limit: 20})
		if err != nil || total != 1 || byType[0].ID() != disabled.ID {
			t.Fatalf("event filter: total=%d err=%v", total, err)
		}
	})

	t.Run("delete removes the alert", func(t *testing.T) {
		rec := NewAlert(seed.NewProject(t), "doomed", models.EventIssuance, base)
		seed.AddAlert(t, rec)
		if err := s.Delete(ctx, rec.ID); err != nil {
			t.Fatal(err)
		}
		if got, err := s.FindByID(ctx, rec.ID); err != nil || got != nil {
			t.Fatalf("still found: %v, %v", got, err)
		}
	})

	t.Run("match certificates", func(t *testing.T) {
		project := seed.NewProject(t)
		soon := NewCertificate(project, "api.example.com", 24*time.Hour)
		later := NewCertificate(project, "www.example.com", 90*24*time.Hour)
		other := NewCertificate(project, "internal.corp", 48*time.Hour)
		expired := NewCertificate(project, "old.example.com", -time.Hour)
		revoked := NewCertificate(project, "revoked.example.com", 24*time.Hour)
		revoked.Status = "revoked"
		renewed := NewCertificate(project, "renewed.example.com", 24*time.Hour)
		renewed.Renewed = true
		for _, c := range []Certificate{soon, later, other, expired, revoked, renewed} {
			seed.AddCertificate(t, c)
		}
		contains := []models.FilterRule{{Field: models.FieldCommonName, Operator: models.OpContains, Value: models.FilterValue{Str: ptr("example")}}}

		got, total, err := s.MatchCertificates(ctx, models.MatchQuery{ProjectID: project, Filters: contains, LiveOnly: true, Limit: 20})
		if err != nil || total != 2 || len(got) != 2 || got[0].ID != soon.ID || got[1].ID != later.ID {
			t.Fatalf("live matches: total=%d err=%v got=%+v", total, err, got)
		}
		if got[0].EnrollmentType != models.OriginUnknown || got[0].SAN == nil {
			t.Fatalf("unexpected certificate shape: %+v", got[0])
		}

		interval := "7 days"
		got, total, err = s.MatchCertificates(ctx, models.MatchQuery{ProjectID: project, Filters: contains, Interval: &interval, Limit: 20})
		if err != nil || total != 1 || got[0].ID != soon.ID {
			t.Fatalf("window matches: total=%d err=%v", total, err)
		}

		all, total, err := s.MatchCertificates(ctx, models.MatchQuery{ProjectID: project, Limit: 20})
		if err != nil || total != 5 || len(all) != 5 {
			t.Fatalf("unfiltered matches: total=%d err=%v", total, err)
		}

		starts := []models.FilterRule{{Field: models.FieldCommonName, Operator: models.OpStartsWith, Value: models.FilterValue{Str: ptr("www")}}}
		got, total, err = s.MatchCertificates(ctx, models.MatchQuery{ProjectID: project, Filters: starts, LiveOnly: true, Limit: 20})
		if err != nil || total != 1 || got[0].ID != later.ID {
			t.Fatalf("starts_with: total=%d err=%v", total, err)
		}

		alert := NewAlert(project, "seen", models.EventExpiration, base)
		seed.AddAlert(t, alert)
		seed.MarkAlerted(t, alert.ID, soon.ID)
		got, total, err = s.MatchCertificates(ctx, models.MatchQuery{ProjectID: project, Filters: contains, LiveOnly: true, ExcludeAlertedBy: &alert.ID, Limit: 20})
		if err != nil || total != 1 || got[0].ID != later.ID {
			t.Fatalf("exclude alerted: total=%d err=%v", total, err)
		}

		got, total, err = s.MatchCertificates(ctx, models.MatchQuery{ProjectID: project, Filters: contains, LiveOnly: true, Limit: 1, Offset: 1})
		if err != nil || total != 2 || len(got) != 1 || got[0].ID != later.ID {
			t.Fatalf("paging: total=%d err=%v", total, err)
		}
	})
}
