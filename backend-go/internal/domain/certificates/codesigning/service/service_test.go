package service_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/service"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
	codesigningtest "github.com/infisical/api/internal/domain/certificates/codesigning/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakePermission struct {
	access     models.Access
	signerIDs  []uuid.UUID
	projectErr error
	calls      int
}

func (p *fakePermission) SignerAccess(context.Context, *auth.Identity, string, uuid.UUID) (models.Access, error) {
	p.calls++
	return p.access, nil
}

func (p *fakePermission) ProjectSigners(context.Context, *auth.Identity, string) ([]uuid.UUID, error) {
	return p.signerIDs, p.projectErr
}

type fakeLocker struct{ held bool }

func (l fakeLocker) LockSigner(context.Context, uuid.UUID) (func(context.Context), bool, error) {
	if l.held {
		return nil, false, nil
	}
	return func(context.Context) {}, true, nil
}

var now = time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)

type env struct {
	store     *codesigningtest.FakeStore
	perm      *fakePermission
	svc       *service.Service
	actor     *auth.Identity
	approvers *fakeApprovers
	approvals *fakeApprovals
	cache     *codesigningtest.FakeCache
}

func newEnv(t *testing.T, role models.Role) *env {
	t.Helper()
	e := &env{
		store: codesigningtest.NewFakeStore(),
		perm:  &fakePermission{access: roleAccess(role)},
		cache: codesigningtest.NewFakeCache(),
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New(), AuthMode: auth.AuthModeJWT},
	}
	e.approvers = &fakeApprovers{}
	e.approvals = &fakeApprovals{}
	e.withLocker(t, fakeLocker{})
	return e
}

func (e *env) withLocker(t *testing.T, locker service.Locker) {
	t.Helper()
	e.svc = service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: e.store, Tx: pgtx.NewInMemoryRunner(service.Stores{Signers: e.store}, e.store.Snapshot),
		Permission: e.perm, Locker: locker, Approvers: e.approvers, Approvals: e.approvals, SigningRequests: e.approvals, Keys: fakeKeys{}, Now: func() time.Time { return now },
		Cache: e.cache,
	})
}

func roleAccess(role models.Role) models.Access {
	return models.Access{SignerMember: true, ProjectMember: true, Grants: []models.Grant{{Slug: string(role)}}}
}

func ptr[T any](v T) *T { return &v }

func (e *env) seed(status models.Status, withCert bool) models.Record {
	rec := models.Record{
		ID: uuid.New(), ProjectID: "project-1", Name: "release-signer", Status: status, OwnerOrgID: e.actor.OrgID,
		KeyAlgorithm: "RSA_2048", CertificateTTLDays: ptr(365), CertificateRenewBeforeDays: ptr(14),
		CreatedAt: now.Add(-time.Hour), UpdatedAt: now.Add(-time.Hour),
	}
	if withCert {
		rec.CertificateID = ptr(uuid.New())
	}
	rec = e.store.SeedSigner(rec)
	if withCert {
		e.store.SeedCertificate(rec.ID, models.CertificateDetail{CertificateSummary: models.CertificateSummary{
			CommonName: ptr("release"), Status: ptr("active"), NotAfter: ptr(now.Add(24 * time.Hour)),
		}})
	}
	return rec
}

func (e *env) current(t *testing.T, id uuid.UUID) models.Record {
	t.Helper()
	s, err := e.store.FindByID(context.Background(), id)
	require.NoError(t, err)
	require.NotNil(t, s)
	return s.Record()
}

func requireErr(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	require.ErrorAs(t, err, &e)
	require.Equal(t, status, e.Status)
	if message != "" {
		require.Equal(t, message, e.Message)
	}
}

func TestSignerInAnotherOrgIsNotFoundBeforePermission(t *testing.T) {
	e := newEnv(t, models.RoleAdmin)
	rec := e.seed(models.StatusActive, true)
	other := *e.actor
	other.OrgID = uuid.New()

	_, err := e.svc.Get(context.Background(), &other, rec.ID)
	requireErr(t, err, 404, "Signer with ID '"+rec.ID.String()+"' not found")
	require.Zero(t, e.perm.calls)
}

func TestGetRefusesNonMember(t *testing.T) {
	e := newEnv(t, models.RoleAdmin)
	e.perm.access = models.Access{ProjectMember: true}
	rec := e.seed(models.StatusActive, true)

	_, err := e.svc.Get(context.Background(), e.actor, rec.ID)
	requireErr(t, err, 403, "You are not a member of this pki-signer.")
}

func TestGetShowsExpiredCertificateAsExpired(t *testing.T) {
	e := newEnv(t, models.RoleAuditor)
	rec := e.seed(models.StatusActive, false)
	rec.CertificateID = ptr(uuid.New())
	e.store.SeedSigner(rec)
	e.store.SeedCertificate(rec.ID, models.CertificateDetail{CertificateSummary: models.CertificateSummary{
		Status: ptr("active"), NotAfter: ptr(now.Add(-time.Minute)),
	}})

	overview, err := e.svc.Get(context.Background(), e.actor, rec.ID)
	require.NoError(t, err)
	require.Equal(t, models.StatusExpired, overview.Status)
}

func TestUpdate(t *testing.T) {
	t.Run("edits the settings", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		rec := e.seed(models.StatusActive, true)
		updated, err := e.svc.Update(context.Background(), e.actor, rec.ID, models.Change{
			Name: ptr("renamed"), Description: models.Nullable[string]{Set: true, Value: ptr("ships releases")},
		})
		require.NoError(t, err)
		require.Equal(t, "renamed", updated.Name())
		got := e.current(t, rec.ID)
		require.Equal(t, "renamed", got.Name)
		require.Equal(t, "ships releases", *got.Description)
	})

	t.Run("an empty change returns the signer unchanged", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		rec := e.seed(models.StatusActive, true)
		updated, err := e.svc.Update(context.Background(), e.actor, rec.ID, models.Change{})
		require.NoError(t, err)
		require.Equal(t, rec.Name, updated.Name())
		require.Equal(t, rec.UpdatedAt, e.current(t, rec.ID).UpdatedAt)
	})

	t.Run("an operator cannot edit and nothing changes", func(t *testing.T) {
		e := newEnv(t, models.RoleOperator)
		rec := e.seed(models.StatusActive, true)
		_, err := e.svc.Update(context.Background(), e.actor, rec.ID, models.Change{Name: ptr("renamed")})
		requireErr(t, err, 403, "")
		require.Equal(t, rec.Name, e.current(t, rec.ID).Name)
	})

	t.Run("a renewal window as long as the validity is refused and nothing changes", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		rec := e.seed(models.StatusActive, true)
		rec.CertificateTTLDays = ptr(10)
		e.store.SeedSigner(rec)
		_, err := e.svc.Update(context.Background(), e.actor, rec.ID, models.Change{
			Name: ptr("renamed"), RenewBeforeDays: models.Nullable[int]{Set: true, Value: ptr(10)},
		})
		requireErr(t, err, 400, "")
		got := e.current(t, rec.ID)
		require.Equal(t, rec.Name, got.Name)
		require.Equal(t, 14, *got.CertificateRenewBeforeDays)
	})
}

func TestEnable(t *testing.T) {
	t.Run("turns a disabled signer on", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		rec := e.seed(models.StatusDisabled, true)
		signer, err := e.svc.Enable(context.Background(), e.actor, rec.ID)
		require.NoError(t, err)
		require.Equal(t, models.StatusActive, signer.Status())
		require.Equal(t, models.StatusActive, e.current(t, rec.ID).Status)
	})

	t.Run("refuses a signer that is not disabled", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		rec := e.seed(models.StatusFailed, true)
		_, err := e.svc.Enable(context.Background(), e.actor, rec.ID)
		requireErr(t, err, 400, "Signer 'release-signer' is not disabled (current status: failed).")
		require.Equal(t, models.StatusFailed, e.current(t, rec.ID).Status)
	})

	t.Run("refuses a signer without a certificate", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		rec := e.seed(models.StatusDisabled, false)
		_, err := e.svc.Enable(context.Background(), e.actor, rec.ID)
		requireErr(t, err, 400, "Signer 'release-signer' has no certificate. Reissue from a CA before enabling.")
		require.Equal(t, models.StatusDisabled, e.current(t, rec.ID).Status)
	})

	t.Run("an operator cannot manage status", func(t *testing.T) {
		e := newEnv(t, models.RoleOperator)
		rec := e.seed(models.StatusDisabled, true)
		_, err := e.svc.Enable(context.Background(), e.actor, rec.ID)
		requireErr(t, err, 403, "")
		require.Equal(t, models.StatusDisabled, e.current(t, rec.ID).Status)
	})

	t.Run("a held lock is refused and nothing changes", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		e.withLocker(t, fakeLocker{held: true})
		rec := e.seed(models.StatusDisabled, true)
		_, err := e.svc.Enable(context.Background(), e.actor, rec.ID)
		require.Error(t, err)
		require.Equal(t, models.StatusDisabled, e.current(t, rec.ID).Status)
	})
}

func TestDisable(t *testing.T) {
	t.Run("turns an active signer off", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		rec := e.seed(models.StatusActive, true)
		signer, err := e.svc.Disable(context.Background(), e.actor, rec.ID)
		require.NoError(t, err)
		require.Equal(t, models.StatusDisabled, signer.Status())
		require.Equal(t, models.StatusDisabled, e.current(t, rec.ID).Status)
	})

	t.Run("a disabled signer is returned as it is", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		rec := e.seed(models.StatusDisabled, true)
		signer, err := e.svc.Disable(context.Background(), e.actor, rec.ID)
		require.NoError(t, err)
		require.Equal(t, models.StatusDisabled, signer.Status())
		require.Equal(t, rec.UpdatedAt, e.current(t, rec.ID).UpdatedAt)
	})

	t.Run("refuses a signer being revoked", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		rec := e.seed(models.StatusRevocationPending, true)
		_, err := e.svc.Disable(context.Background(), e.actor, rec.ID)
		requireErr(t, err, 400, "Signer 'release-signer' is being revoked. Wait for the revoke to finish, or revoke the certificate again if it didn't finish.")
		require.Equal(t, models.StatusRevocationPending, e.current(t, rec.ID).Status)
	})

	t.Run("refuses a signer whose certificate was revoked", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		rec := e.seed(models.StatusActive, true)
		e.store.SeedCertificate(rec.ID, models.CertificateDetail{CertificateSummary: models.CertificateSummary{Status: ptr("revoked")}})
		_, err := e.svc.Disable(context.Background(), e.actor, rec.ID)
		requireErr(t, err, 400, "Signer 'release-signer' can't be used because its certificate was revoked. Reissue it with a new key from the signer's options to keep signing.")
		require.Equal(t, models.StatusActive, e.current(t, rec.ID).Status)
	})
}

func TestListShowsOnlyTheActorsSigners(t *testing.T) {
	e := newEnv(t, models.RoleOperator)
	mine := e.seed(models.StatusActive, true)
	e.seed(models.StatusActive, true)

	e.perm.signerIDs = []uuid.UUID{mine.ID}
	items, total, err := e.svc.List(context.Background(), e.actor, &service.ListInput{ProjectID: "project-1", Query: store.ListQuery{Limit: 20, OrderBy: store.OrderByCreatedAt}})
	require.NoError(t, err)
	require.Equal(t, 1, total)
	require.Len(t, items, 1)
	require.Equal(t, mine.ID, items[0].Signer.ID())

	e.perm.signerIDs = []uuid.UUID{}
	items, total, err = e.svc.List(context.Background(), e.actor, &service.ListInput{ProjectID: "project-1", Query: store.ListQuery{Limit: 20, OrderBy: store.OrderByCreatedAt}})
	require.NoError(t, err)
	require.Zero(t, total)
	require.Empty(t, items)

	e.perm.signerIDs = nil
	_, total, err = e.svc.List(context.Background(), e.actor, &service.ListInput{ProjectID: "project-1", Query: store.ListQuery{Limit: 20, OrderBy: store.OrderByCreatedAt}})
	require.NoError(t, err)
	require.Equal(t, 2, total)

	e.perm.projectErr = errutil.Forbidden("denied").WithName("PermissionDenied")
	_, _, err = e.svc.List(context.Background(), e.actor, &service.ListInput{ProjectID: "project-1"})
	requireErr(t, err, 403, "denied")
}

func TestOperations(t *testing.T) {
	e := newEnv(t, models.RoleAuditor)
	rec := e.seed(models.StatusActive, true)
	other := e.seed(models.StatusActive, true)
	op := e.store.SeedOperation(models.Operation{ID: uuid.New(), SignerID: rec.ID, ProjectID: "project-1", Status: models.OperationSuccess, CreatedAt: now})
	foreign := e.store.SeedOperation(models.Operation{ID: uuid.New(), SignerID: other.ID, ProjectID: "project-1", Status: models.OperationSuccess, CreatedAt: now})

	_, ops, total, err := e.svc.ListOperations(context.Background(), e.actor, rec.ID, store.OperationQuery{Limit: 20})
	require.NoError(t, err)
	require.Equal(t, 1, total)
	require.Equal(t, op.ID, ops[0].ID)

	_, got, err := e.svc.GetOperation(context.Background(), e.actor, rec.ID, op.ID)
	require.NoError(t, err)
	require.Equal(t, op.ID, got.ID)

	_, _, err = e.svc.GetOperation(context.Background(), e.actor, rec.ID, foreign.ID)
	requireErr(t, err, 404, "Signing operation '"+foreign.ID.String()+"' not found on this signer.")

	e.perm.access = models.Access{}
	_, _, _, err = e.svc.ListOperations(context.Background(), e.actor, rec.ID, store.OperationQuery{Limit: 20})
	requireErr(t, err, 403, "")
}
