package service_test

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeOrgIdentityAccess struct {
	denied    bool
	outranked bool
	rootOrg   *service.RootOrg
	adminIDs  map[string]bool
}

func (f *fakeOrgIdentityAccess) AssertOrgAccess(context.Context, *auth.Identity, service.IdentityAction) error {
	if f.denied {
		return errutil.Forbidden("denied")
	}
	return nil
}

func (f *fakeOrgIdentityAccess) AssertOutranks(_ context.Context, _ *auth.Identity, _ string, _ service.IdentityAction, message string) error {
	if f.outranked {
		return errutil.Forbidden("%s", message)
	}
	return nil
}

func (f *fakeOrgIdentityAccess) IsInstanceAdminIdentity(_ context.Context, identityID string) (bool, error) {
	return f.adminIDs[identityID], nil
}

func (f *fakeOrgIdentityAccess) FindIdentityRootOrg(context.Context, string) (*service.RootOrg, error) {
	return f.rootOrg, nil
}

type identitiesHarness struct {
	*harness
	access *fakeOrgIdentityAccess
	svc    *service.Identities
	actor  *auth.Identity
}

func newIdentitiesHarness(t *testing.T) *identitiesHarness {
	t.Helper()
	h := newHarness(t)
	th := &identitiesHarness{harness: h, access: &fakeOrgIdentityAccess{adminIDs: map[string]bool{}}}
	stores := service.Stores{Identities: h.identities, AccessTokens: h.tokens, Revocations: h.revocations}
	th.svc = service.NewIdentities(service.IdentitiesDeps{
		Identities: h.identities, Memberships: h.memberships, Access: th.access, Admins: th.access, RootOrgs: th.access,
		AccessTokens: h.accessToken, Now: func() time.Time { return h.now },
		Tx: pgtx.NewInMemoryRunner(stores, func() func() {
			restoreIdentities, restoreRevocations := h.identities.Snapshot(), h.revocations.Snapshot()
			return func() {
				restoreIdentities()
				restoreRevocations()
			}
		}),
	})
	th.actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.MustParse(h.orgID)}
	return th
}

func (th *identitiesHarness) assertUnchanged(t *testing.T, wantDisabled bool, wantMarkers int) {
	t.Helper()
	stored, err := th.identities.FindByID(t.Context(), th.identity.ID())
	if err != nil || stored == nil {
		t.Fatalf("FindByID: %v, %v", stored, err)
	}
	if stored.IsDisabled() != wantDisabled {
		t.Errorf("isDisabled = %v, want %v", stored.IsDisabled(), wantDisabled)
	}
	if got := th.revocations.Count(); got != wantMarkers {
		t.Errorf("revocation markers = %d, want %d", got, wantMarkers)
	}
}

func TestIdentitiesSetDisabled(t *testing.T) {
	t.Run("disabling marks the identity's tokens revoked and enabling clears the marker", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		disabled, err := th.svc.SetDisabled(t.Context(), th.actor, th.identity.ID(), true)
		if err != nil {
			t.Fatalf("SetDisabled(true): %v", err)
		}
		if !disabled.IsDisabled() {
			t.Error("the returned identity is not disabled")
		}
		th.assertUnchanged(t, true, 1)

		again, err := th.svc.SetDisabled(t.Context(), th.actor, th.identity.ID(), true)
		if err != nil || !again.IsDisabled() {
			t.Fatalf("SetDisabled(true) twice: %v, %v", again, err)
		}
		th.assertUnchanged(t, true, 1)

		enabled, err := th.svc.SetDisabled(t.Context(), th.actor, th.identity.ID(), false)
		if err != nil {
			t.Fatalf("SetDisabled(false): %v", err)
		}
		if enabled.IsDisabled() {
			t.Error("the returned identity is still disabled")
		}
		th.assertUnchanged(t, false, 0)
	})

	rejections := []struct {
		name    string
		arrange func(th *identitiesHarness) (identityID string)
		status  int
		message string
	}{
		{
			name:    "an identity outside the actor's org is not found before any permission check",
			arrange: func(th *identitiesHarness) string { th.access.denied = true; return uuid.NewString() },
			status:  http.StatusNotFound,
		},
		{
			name:    "the actor lacks the edit permission",
			arrange: func(th *identitiesHarness) string { th.access.denied = true; return th.identity.ID() },
			status:  http.StatusForbidden, message: "denied",
		},
		{
			name: "only an instance admin changes an instance admin identity",
			arrange: func(th *identitiesHarness) string {
				th.access.adminIDs[th.identity.ID()] = true
				return th.identity.ID()
			},
			status:  http.StatusForbidden,
			message: "You are attempting to modify an instance admin identity. This requires elevated instance admin privileges",
		},
		{
			name: "an identity cannot disable itself",
			arrange: func(th *identitiesHarness) string {
				th.actor = &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.MustParse(th.identity.ID()), OrgID: th.actor.OrgID}
				return th.identity.ID()
			},
			status:  http.StatusBadRequest,
			message: "A machine identity can't disable itself. Ask an admin or another identity to disable it.",
		},
		{
			name:    "the identity holds privileges the actor lacks",
			arrange: func(th *identitiesHarness) string { th.access.outranked = true; return th.identity.ID() },
			status:  http.StatusForbidden, message: "Failed to disable or enable a more privileged identity",
		},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			th := newIdentitiesHarness(t)
			identityID := tc.arrange(th)
			_, err := th.svc.SetDisabled(t.Context(), th.actor, identityID, true)
			var appErr *errutil.Error
			if !errors.As(err, &appErr) || appErr.Status != tc.status {
				t.Fatalf("err = %v, want status %d", err, tc.status)
			}
			if tc.message != "" && appErr.Message != tc.message {
				t.Errorf("message = %q, want %q", appErr.Message, tc.message)
			}
			th.assertUnchanged(t, false, 0)
		})
	}
}

func TestIdentitiesRootOrg(t *testing.T) {
	th := newIdentitiesHarness(t)
	th.access.rootOrg = &service.RootOrg{ID: th.orgID, Name: "Acme", Slug: "acme"}
	org, err := th.svc.RootOrg(t.Context(), th.identity.ID())
	if err != nil || org == nil || org.Slug != "acme" {
		t.Fatalf("RootOrg = %v, %v", org, err)
	}
}
