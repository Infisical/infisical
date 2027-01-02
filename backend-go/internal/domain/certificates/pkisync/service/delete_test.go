package service_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/domain/certificates/pkisync/service"
	pkisynctest "github.com/infisical/api/internal/domain/certificates/pkisync/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeAlerts struct {
	byType  map[string][]models.AlertCondition
	deleted []string
}

func (f *fakeAlerts) ListForUpdate(_ context.Context, _ *pgtx.Tx, resourceType, _ string) ([]models.AlertCondition, error) {
	var out []models.AlertCondition
	for _, a := range f.byType[resourceType] {
		if !slices.Contains(f.deleted, a.ID) {
			out = append(out, a)
		}
	}
	return out, nil
}

func (f *fakeAlerts) DeleteByIDs(_ context.Context, _ *pgtx.Tx, ids []string) error {
	f.deleted = append(f.deleted, ids...)
	return nil
}

type deletePerms struct{ allowed bool }

func (p deletePerms) Project(context.Context, *auth.Identity, string) (service.ProjectPermission, error) {
	return deleteRules(p), nil
}

func (p deletePerms) CertificateRead(context.Context, *auth.Identity, string, uuid.UUID) (service.CertificateRead, error) {
	return service.CertificateRead{Unrestricted: true}, nil
}

func (p deletePerms) AllowedOnApplication(context.Context, *auth.Identity, string, uuid.UUID, service.Action) (bool, error) {
	return p.allowed, nil
}

type deleteRules struct{ allowed bool }

func (r deleteRules) Can(service.Action, *service.Subject) bool { return r.allowed }

func condition(t *testing.T, v map[string]any) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return raw
}

func setupDelete(allowed bool, alerts *fakeAlerts) (*service.Service, *pkisynctest.FakeStore) {
	fake := pkisynctest.NewFakeStore()
	svc := service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store:      fake,
		Tx:         pgtx.NewInMemoryRunner(service.Stores{Syncs: fake}, fake.Snapshot),
		Permission: deletePerms{allowed},
		Alerts:     alerts,
	})
	return svc, fake
}

func TestDeleteRemovesSyncLinksAndOrphanedAlerts(t *testing.T) {
	alerts := &fakeAlerts{}
	svc, fake := setupDelete(true, alerts)
	project := uuid.NewString()
	doomed := pkisynctest.NewSync(project, "doomed", models.DestChef, time.Now())
	other := pkisynctest.NewSync(project, "other", models.DestChef, time.Now())
	fake.AddSync(doomed)
	fake.AddSync(other)
	fake.AddCertificate(pkisynctest.NewLink(doomed.ID, "a.example.com", time.Now()))
	alerts.byType = map[string][]models.AlertCondition{
		models.SyncAlertResourceType: {
			{ID: "only-doomed", Condition: condition(t, map[string]any{"syncIds": []string{doomed.ID.String()}})},
			{ID: "names-other", Condition: condition(t, map[string]any{"syncIds": []string{doomed.ID.String(), other.ID.String()}})},
			{ID: "unrelated", Condition: condition(t, map[string]any{"syncIds": []string{other.ID.String()}})},
		},
		models.ApplicationAlertResourceType: {
			{ID: "app-only-doomed", Condition: condition(t, map[string]any{"syncIds": []string{doomed.ID.String()}})},
			{ID: "app-names-other", Condition: condition(t, map[string]any{"syncIds": []string{doomed.ID.String(), other.ID.String()}})},
		},
	}

	got, err := svc.Delete(t.Context(), actor, doomed.ID)
	require.NoError(t, err)
	require.Equal(t, "doomed", got.Name)
	gone, err := fake.FindByID(t.Context(), doomed.ID)
	require.NoError(t, err)
	require.Nil(t, gone)
	_, total, err := fake.ListCertificates(t.Context(), doomed.ID, 0, 10)
	require.NoError(t, err)
	require.Zero(t, total)
	require.ElementsMatch(t, []string{"only-doomed", "app-only-doomed"}, alerts.deleted)
}

func TestDeleteAlertNamingSyncOutsideItsApplicationsIsDeleted(t *testing.T) {
	alerts := &fakeAlerts{}
	svc, fake := setupDelete(true, alerts)
	project := uuid.NewString()
	doomed := pkisynctest.NewSync(project, "doomed", models.DestChef, time.Now())
	other := pkisynctest.NewSync(project, "other", models.DestChef, time.Now())
	fake.AddSync(doomed)
	fake.AddSync(other)
	alerts.byType = map[string][]models.AlertCondition{
		models.SyncAlertResourceType: {
			{ID: "app-mismatch", Condition: condition(t, map[string]any{
				"syncIds": []string{doomed.ID.String(), other.ID.String()}, "applicationIds": []string{uuid.NewString()},
			})},
		},
	}
	_, err := svc.Delete(t.Context(), actor, doomed.ID)
	require.NoError(t, err)
	require.Equal(t, []string{"app-mismatch"}, alerts.deleted)
}

func TestDeleteRejections(t *testing.T) {
	t.Run("unknown sync is 404", func(t *testing.T) {
		svc, _ := setupDelete(true, &fakeAlerts{})
		_, err := svc.Delete(t.Context(), actor, uuid.New())
		require.Equal(t, 404, statusOf(t, err))
	})
	t.Run("denied project permission leaves the sync", func(t *testing.T) {
		alerts := &fakeAlerts{}
		svc, fake := setupDelete(false, alerts)
		sy := pkisynctest.NewSync(uuid.NewString(), "kept", models.DestChef, time.Now())
		fake.AddSync(sy)
		_, err := svc.Delete(t.Context(), actor, sy.ID)
		require.Equal(t, 403, statusOf(t, err))
		still, err := fake.FindByID(t.Context(), sy.ID)
		require.NoError(t, err)
		require.NotNil(t, still)
		require.Empty(t, alerts.deleted)
	})
	t.Run("denied application permission leaves the sync", func(t *testing.T) {
		svc, fake := setupDelete(false, &fakeAlerts{})
		sy := pkisynctest.NewSync(uuid.NewString(), "kept", models.DestChef, time.Now())
		app := uuid.New()
		sy.ApplicationID = &app
		fake.AddSync(sy)
		_, err := svc.Delete(t.Context(), actor, sy.ID)
		require.Equal(t, 403, statusOf(t, err))
		still, err := fake.FindByID(t.Context(), sy.ID)
		require.NoError(t, err)
		require.NotNil(t, still)
	})
}
