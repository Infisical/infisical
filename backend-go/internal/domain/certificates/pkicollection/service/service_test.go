package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/pkicollection/models"
	"github.com/infisical/api/internal/domain/certificates/pkicollection/service"
	"github.com/infisical/api/internal/domain/certificates/pkicollection/store"
	pkicollectiontest "github.com/infisical/api/internal/domain/certificates/pkicollection/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakePermission struct {
	denied map[service.Action]bool
	calls  []service.Action
}

func (p *fakePermission) Assert(_ context.Context, _ *auth.Identity, _ string, action service.Action) error {
	p.calls = append(p.calls, action)
	if p.denied[action] {
		return errutil.Forbidden("You are not allowed to %s on pki-collections", action).WithName("PermissionDenied")
	}
	return nil
}

type fakeCAs map[uuid.UUID]string

func (c fakeCAs) ExistsInProject(_ context.Context, projectID string, id uuid.UUID) (bool, error) {
	return c[id] == projectID, nil
}

type fakeCerts struct {
	byID     map[uuid.UUID]*service.Certificate
	project  map[uuid.UUID]string
	lockedAs map[uuid.UUID]*service.Certificate
}

func (c *fakeCerts) FindInProject(_ context.Context, projectID string, id uuid.UUID) (*service.Certificate, error) {
	if c.project[id] != projectID {
		return nil, nil
	}
	return c.byID[id], nil
}

func (c *fakeCerts) FindForShare(_ context.Context, id uuid.UUID) (*service.Certificate, error) {
	if cert, ok := c.lockedAs[id]; ok {
		return cert, nil
	}
	return c.byID[id], nil
}

type env struct {
	svc   *service.Service
	store *pkicollectiontest.FakeStore
	perm  *fakePermission
	cas   fakeCAs
	certs *fakeCerts
	actor *auth.Identity
	proj  string
}

func newEnv(t *testing.T) *env {
	t.Helper()
	st := pkicollectiontest.NewFakeStore()
	e := &env{
		store: st, perm: &fakePermission{denied: map[service.Action]bool{}}, cas: fakeCAs{},
		certs: &fakeCerts{byID: map[uuid.UUID]*service.Certificate{}, project: map[uuid.UUID]string{}, lockedAs: map[uuid.UUID]*service.Certificate{}},
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()},
		proj:  uuid.NewString(),
	}
	e.svc = service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: st, Permission: e.perm, CAs: e.cas, Certificates: e.certs,
		Tx: pgtx.NewInMemoryRunner(service.Stores{Collections: st, Certificates: e.certs}, st.Snapshot),
	})
	return e
}

func (e *env) collection(t *testing.T) *models.Collection {
	t.Helper()
	c, err := e.svc.Create(t.Context(), e.actor, e.proj, "web", "")
	require.NoError(t, err)
	return c
}

func requireErr(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	require.ErrorAs(t, err, &e)
	require.Equal(t, status, e.Status)
	require.Equal(t, message, e.Message)
}

func TestCreateRequiresCreatePermission(t *testing.T) {
	e := newEnv(t)
	e.perm.denied[service.ActionCreate] = true
	_, err := e.svc.Create(t.Context(), e.actor, e.proj, "web", "")
	requireErr(t, err, 403, "You are not allowed to create on pki-collections")
	n, _ := e.store.CountItems(t.Context(), uuid.New())
	require.Zero(t, n)
}

func TestMissingCollectionIsNotFoundBeforePermission(t *testing.T) {
	e := newEnv(t)
	id := uuid.NewString()
	_, err := e.svc.Get(t.Context(), e.actor, id)
	requireErr(t, err, 404, "PKI collection with ID '"+id+"' not found")
	require.Empty(t, e.perm.calls)
}

func TestUpdateKeepsOmittedFields(t *testing.T) {
	e := newEnv(t)
	c := e.collection(t)
	desc := "edge"
	updated, err := e.svc.Update(t.Context(), e.actor, c.ID().String(), nil, &desc)
	require.NoError(t, err)
	require.Equal(t, "web", updated.Name())
	require.Equal(t, "edge", updated.Description())

	e.perm.denied[service.ActionEdit] = true
	name := "other"
	_, err = e.svc.Update(t.Context(), e.actor, c.ID().String(), &name, nil)
	requireErr(t, err, 403, "You are not allowed to edit on pki-collections")
	still, _ := e.store.FindByID(t.Context(), c.ID())
	require.Equal(t, "web", still.Name())
}

func TestDeleteRejectedLeavesCollection(t *testing.T) {
	e := newEnv(t)
	c := e.collection(t)
	e.perm.denied[service.ActionDelete] = true
	_, err := e.svc.Delete(t.Context(), e.actor, c.ID().String())
	requireErr(t, err, 403, "You are not allowed to delete on pki-collections")
	still, _ := e.store.FindByID(t.Context(), c.ID())
	require.NotNil(t, still)

	e.perm.denied[service.ActionDelete] = false
	deleted, err := e.svc.Delete(t.Context(), e.actor, c.ID().String())
	require.NoError(t, err)
	require.Equal(t, c.ID(), deleted.ID())
	gone, _ := e.store.FindByID(t.Context(), c.ID())
	require.Nil(t, gone)
}

func TestAddCA(t *testing.T) {
	e := newEnv(t)
	c := e.collection(t)
	caID := uuid.New()

	_, _, err := e.svc.AddItem(t.Context(), e.actor, c.ID().String(), models.ItemTypeCA, caID.String())
	requireErr(t, err, 404, "CA with ID '"+caID.String()+"' not found")

	e.cas[caID] = e.proj
	_, item, err := e.svc.AddItem(t.Context(), e.actor, c.ID().String(), models.ItemTypeCA, caID.String())
	require.NoError(t, err)
	require.Equal(t, models.ItemTypeCA, item.Type())
	require.Equal(t, caID, item.ItemID())

	_, _, err = e.svc.AddItem(t.Context(), e.actor, c.ID().String(), models.ItemTypeCA, caID.String())
	requireErr(t, err, 400, "CA is already part of the PKI collection")
	n, _ := e.store.CountItems(t.Context(), c.ID())
	require.Equal(t, 1, n)
}

func TestAddCertificate(t *testing.T) {
	e := newEnv(t)
	c := e.collection(t)
	certID := uuid.New()

	_, _, err := e.svc.AddItem(t.Context(), e.actor, c.ID().String(), models.ItemTypeCertificate, certID.String())
	requireErr(t, err, 404, "Certificate with ID '"+certID.String()+"' not found")

	e.certs.project[certID] = e.proj
	e.certs.byID[certID] = &service.Certificate{DisplayName: "api.example.com"}
	deletedAt := time.Date(2026, 3, 4, 5, 6, 7, 8_000_000, time.UTC)
	e.certs.lockedAs[certID] = &service.Certificate{DisplayName: "api.example.com", DeletedAt: &deletedAt}
	_, _, err = e.svc.AddItem(t.Context(), e.actor, c.ID().String(), models.ItemTypeCertificate, certID.String())
	requireErr(t, err, 400, "Certificate 'api.example.com' was deleted on 2026-03-04T05:06:07.008Z. It can't be added to a collection.")
	n, _ := e.store.CountItems(t.Context(), c.ID())
	require.Zero(t, n)

	delete(e.certs.lockedAs, certID)
	_, item, err := e.svc.AddItem(t.Context(), e.actor, c.ID().String(), models.ItemTypeCertificate, certID.String())
	require.NoError(t, err)
	require.Equal(t, models.ItemTypeCertificate, item.Type())

	_, _, err = e.svc.AddItem(t.Context(), e.actor, c.ID().String(), models.ItemTypeCertificate, certID.String())
	requireErr(t, err, 400, "Certificate already part of the PKI collection")
}

func TestAddItemChecksCreatePermission(t *testing.T) {
	e := newEnv(t)
	c := e.collection(t)
	e.perm.denied[service.ActionCreate] = true
	_, _, err := e.svc.AddItem(t.Context(), e.actor, c.ID().String(), models.ItemTypeCA, uuid.NewString())
	requireErr(t, err, 403, "You are not allowed to create on pki-collections")
}

func TestListItemsCountsAllTypes(t *testing.T) {
	e := newEnv(t)
	c := e.collection(t)
	caID, certID := uuid.New(), uuid.New()
	e.cas[caID] = e.proj
	e.certs.project[certID] = e.proj
	e.certs.byID[certID] = &service.Certificate{DisplayName: "x"}
	_, _, err := e.svc.AddItem(t.Context(), e.actor, c.ID().String(), models.ItemTypeCA, caID.String())
	require.NoError(t, err)
	_, _, err = e.svc.AddItem(t.Context(), e.actor, c.ID().String(), models.ItemTypeCertificate, certID.String())
	require.NoError(t, err)

	caType := models.ItemTypeCA
	page, err := e.svc.ListItems(t.Context(), e.actor, c.ID().String(), store.ItemFilter{Type: &caType, Limit: 25})
	require.NoError(t, err)
	require.Len(t, page.Items, 1)
	require.Equal(t, 2, page.TotalCount)
}

func TestRemoveItemLooksUpItemBeforePermission(t *testing.T) {
	e := newEnv(t)
	c := e.collection(t)
	e.perm.denied[service.ActionDelete] = true
	missing := uuid.NewString()
	_, _, err := e.svc.RemoveItem(t.Context(), e.actor, c.ID().String(), missing)
	requireErr(t, err, 404, "PKI collection item with ID '"+missing+"' not found")

	caID := uuid.New()
	e.cas[caID] = e.proj
	_, item, err := e.svc.AddItem(t.Context(), e.actor, c.ID().String(), models.ItemTypeCA, caID.String())
	require.NoError(t, err)
	_, _, err = e.svc.RemoveItem(t.Context(), e.actor, c.ID().String(), item.ID().String())
	requireErr(t, err, 403, "You are not allowed to delete on pki-collections")
	n, _ := e.store.CountItems(t.Context(), c.ID())
	require.Equal(t, 1, n)

	e.perm.denied[service.ActionDelete] = false
	_, removed, err := e.svc.RemoveItem(t.Context(), e.actor, c.ID().String(), item.ID().String())
	require.NoError(t, err)
	require.Equal(t, item.ID(), removed.ID())
	n, _ = e.store.CountItems(t.Context(), c.ID())
	require.Zero(t, n)
}
