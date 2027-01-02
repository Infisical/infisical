package service

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeAccess struct{ memberOf string }

func (f fakeAccess) AssertOrgMember(_ context.Context, _ *auth.Identity, orgID string) error {
	if orgID != f.memberOf {
		return errutil.Forbidden("not a member")
	}
	return nil
}

type fakeGroupSync map[uuid.UUID]bool

func (f fakeGroupSync) ManagesGroupMemberships(_ context.Context, orgID uuid.UUID) (bool, error) {
	return f[orgID], nil
}

func TestIsManageGroupMembershipsEnabled(t *testing.T) {
	syncing, plain := uuid.New(), uuid.New()
	svc := New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &Deps{
		Access: fakeAccess{memberOf: syncing.String()}, OIDC: fakeGroupSync{syncing: true},
	})
	enabled, err := svc.IsManageGroupMembershipsEnabled(t.Context(), &auth.Identity{}, syncing.String())
	if err != nil || !enabled {
		t.Fatalf("enabled = %v, %v", enabled, err)
	}

	svc.deps.Access = fakeAccess{memberOf: plain.String()}
	enabled, err = svc.IsManageGroupMembershipsEnabled(t.Context(), &auth.Identity{}, plain.String())
	if err != nil || enabled {
		t.Fatalf("enabled = %v, %v", enabled, err)
	}

	_, err = svc.IsManageGroupMembershipsEnabled(t.Context(), &auth.Identity{}, syncing.String())
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != http.StatusForbidden {
		t.Fatalf("non-member err = %v", err)
	}
}

func TestSignInNotPorted(t *testing.T) {
	var e *errutil.Error
	if !errors.As(SignInNotPorted("LDAP"), &e) || e.Status != http.StatusNotImplemented {
		t.Fatalf("err = %v", e)
	}
}
