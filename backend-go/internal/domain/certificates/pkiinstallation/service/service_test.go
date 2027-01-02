package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/pkiinstallation/models"
	"github.com/infisical/api/internal/domain/certificates/pkiinstallation/service"
	pkiinstallationtest "github.com/infisical/api/internal/domain/certificates/pkiinstallation/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type rules map[string]bool

func (r rules) Assert(action service.Action, subject string) error {
	if r[subject+":"+string(action)] {
		return nil
	}
	return errutil.Forbidden("denied %s %s", action, subject)
}

type perms struct{ rules rules }

func (p perms) Project(context.Context, *auth.Identity, string) (service.ProjectPermission, error) {
	return p.rules, nil
}

type cipher struct{}

func (cipher) Encrypt(_ context.Context, _ string, plaintext []byte) ([]byte, error) {
	return append([]byte("sealed:"), plaintext...), nil
}

type connections map[string]*service.Connection

func (c connections) FindByID(_ context.Context, id string) (*service.Connection, error) {
	return c[id], nil
}

type rescans struct{ queued []uuid.UUID }

func (r *rescans) Queue(_ context.Context, id uuid.UUID) error {
	r.queued = append(r.queued, id)
	return nil
}

var actor = &auth.Identity{ActorID: uuid.New(), OrgID: uuid.New()}

type harness struct {
	svc     *service.Service
	store   *pkiinstallationtest.FakeStore
	rescans *rescans
}

func setup(granted rules, conns connections) harness {
	h := harness{store: pkiinstallationtest.NewFakeStore(), rescans: &rescans{}}
	h.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: h.store, Permission: perms{granted}, Cipher: cipher{}, Connections: conns, Rescans: h.rescans,
	})
	return h
}

func statusOf(t *testing.T, err error) int {
	t.Helper()
	var e *errutil.Error
	require.True(t, errors.As(err, &e), "%v", err)
	return e.Status
}

var all = rules{
	"pki-certificate-installations:read": true, "pki-certificate-installations:edit": true,
	"pki-certificate-installations:delete": true, "pki-discovery:run-scan": true,
}

func keystore(h harness, format string) models.Installation {
	details := map[string]any{}
	if format != "" {
		details["format"] = format
	}
	in := pkiinstallationtest.NewInstallation(uuid.NewString(), "host:/ks", details, time.Now())
	h.store.AddInstallation(in, nil)
	return in
}

func ptr(s string) *string { return &s }

func TestListRequiresRead(t *testing.T) {
	h := setup(rules{}, nil)
	_, _, err := h.svc.List(t.Context(), actor, service.ListInput{ProjectID: uuid.NewString(), Limit: 25})
	require.Equal(t, 403, statusOf(t, err))

	h = setup(all, nil)
	in := keystore(h, "")
	got, total, err := h.svc.List(t.Context(), actor, service.ListInput{ProjectID: in.ProjectID, Limit: 25})
	require.NoError(t, err)
	require.Equal(t, 1, total)
	require.Equal(t, in.ID, got[0].ID)
}

func TestGetShowsOnlyTheActorsOrgConnection(t *testing.T) {
	own, foreign := uuid.NewString(), uuid.NewString()
	h := setup(all, connections{
		own:     {ID: uuid.MustParse(own), Name: "ssh", OrgID: actor.OrgID},
		foreign: {ID: uuid.MustParse(foreign), Name: "other", OrgID: uuid.New()},
	})
	for connectionID, want := range map[string]*string{own: ptr("ssh"), foreign: nil, uuid.NewString(): nil} {
		in := pkiinstallationtest.NewInstallation(uuid.NewString(), "x", map[string]any{"connectionId": connectionID}, time.Now())
		h.store.AddInstallation(in, nil)
		_, conn, err := h.svc.Get(t.Context(), actor, in.ID)
		require.NoError(t, err)
		if want == nil {
			require.Nil(t, conn)
		} else {
			require.Equal(t, *want, conn.Name)
		}
	}
	_, _, err := h.svc.Get(t.Context(), actor, uuid.New())
	require.Equal(t, 404, statusOf(t, err))
}

func TestUpdateSetsPasswordAndQueuesRescan(t *testing.T) {
	h := setup(all, nil)
	in := keystore(h, "pkcs12")
	got, err := h.svc.Update(t.Context(), actor, service.UpdateInput{ID: in.ID, Password: service.PasswordChange{Set: true, Value: ptr("hunter2")}})
	require.NoError(t, err)
	require.True(t, got.HasKeystorePassword)
	require.Equal(t, `sealed:{"keystorePassword":"hunter2"}`, string(h.store.Credentials(in.ID)))
	require.Equal(t, []uuid.UUID{in.ID}, h.rescans.queued)

	got, err = h.svc.Update(t.Context(), actor, service.UpdateInput{ID: in.ID, Password: service.PasswordChange{Set: true}})
	require.NoError(t, err)
	require.False(t, got.HasKeystorePassword)
	require.Nil(t, h.store.Credentials(in.ID))
	require.Len(t, h.rescans.queued, 1)
}

func TestUpdateRejectionsLeaveTheInstallation(t *testing.T) {
	set := service.PasswordChange{Set: true, Value: ptr("pw")}
	cases := map[string]struct {
		granted rules
		format  string
		notKS   bool
		change  service.PasswordChange
		status  int
		message string
	}{
		"no edit":                        {granted: rules{}, change: set, status: 403},
		"set without run-scan":           {granted: rules{"pki-certificate-installations:edit": true}, change: set, status: 403},
		"not a keystore":                 {granted: all, notKS: true, change: service.PasswordChange{Set: true}, status: 400, message: "Installation 'host:/ks' is not a keystore, so it has no password to set"},
		"pem keystore takes no password": {granted: all, format: "pem", change: set, status: 400, message: "Installation 'host:/ks' is a PEM keystore, which is read without a password"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			h := setup(tc.granted, nil)
			in := pkiinstallationtest.NewInstallation(uuid.NewString(), "host:/ks", map[string]any{"format": tc.format}, time.Now())
			if tc.format == "" {
				in = pkiinstallationtest.NewInstallation(uuid.NewString(), "host:/ks", nil, time.Now())
			}
			if tc.notKS {
				in.LocationType = "file"
			}
			h.store.AddInstallation(in, []byte("old"))
			_, err := h.svc.Update(t.Context(), actor, service.UpdateInput{ID: in.ID, Name: ptr("renamed"), Password: tc.change})
			require.Equal(t, tc.status, statusOf(t, err))
			if tc.message != "" {
				require.Contains(t, err.Error(), tc.message)
			}
			still, _ := h.store.FindByID(t.Context(), in.ID)
			require.Equal(t, "host:/ks", *still.Name)
			require.Equal(t, []byte("old"), h.store.Credentials(in.ID))
			require.Empty(t, h.rescans.queued)
		})
	}
	h := setup(all, nil)
	_, err := h.svc.Update(t.Context(), actor, service.UpdateInput{ID: uuid.New(), Name: ptr("x")})
	require.Equal(t, 404, statusOf(t, err))
}

func TestDelete(t *testing.T) {
	h := setup(rules{"pki-certificate-installations:read": true}, nil)
	in := keystore(h, "")
	_, err := h.svc.Delete(t.Context(), actor, in.ID)
	require.Equal(t, 403, statusOf(t, err))
	still, _ := h.store.FindByID(t.Context(), in.ID)
	require.NotNil(t, still)

	h = setup(all, nil)
	in = keystore(h, "")
	got, err := h.svc.Delete(t.Context(), actor, in.ID)
	require.NoError(t, err)
	require.Equal(t, in.ID, got.ID)
	gone, _ := h.store.FindByID(t.Context(), in.ID)
	require.Nil(t, gone)
	_, err = h.svc.Delete(t.Context(), actor, in.ID)
	require.Equal(t, 404, statusOf(t, err))
}
