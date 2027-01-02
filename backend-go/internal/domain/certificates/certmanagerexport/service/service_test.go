package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/certmanagerexport/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeOrgs struct {
	admin   bool
	active  *string
	missing bool
}

func (o *fakeOrgs) IsOrgAdmin(context.Context, *auth.Identity) (bool, error) { return o.admin, nil }
func (o *fakeOrgs) ActiveCertManagerProjectID(context.Context, uuid.UUID) (*string, bool, error) {
	return o.active, !o.missing, nil
}

type fakeProjects map[string]*service.Project

func (p fakeProjects) FindProject(_ context.Context, id string) (*service.Project, error) {
	return p[id], nil
}

func TestExportPreconditions(t *testing.T) {
	org := uuid.New()
	src, dst := uuid.NewString(), uuid.NewString()
	user := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: org}
	cases := []struct {
		name    string
		actor   *auth.Identity
		orgs    fakeOrgs
		projs   fakeProjects
		source  string
		status  int
		message string
	}{
		{"service token", &auth.Identity{Actor: auth.ActorTypeService, OrgID: org}, fakeOrgs{admin: true}, nil, src, 400, "Invalid actor for cert manager export"},
		{"not admin", user, fakeOrgs{}, nil, src, 403, "Only organization admins can export cert manager entities between projects"},
		{"no instance", user, fakeOrgs{admin: true}, nil, src, 400, "Set an active Certificate Manager instance for the organization before exporting"},
		{"same project", user, fakeOrgs{admin: true, active: &dst}, nil, dst, 400, "Source project is already the active Certificate Manager instance"},
		{"missing source", user, fakeOrgs{admin: true, active: &dst}, fakeProjects{}, src, 404, "Source project with ID '" + src + "' not found"},
		{"other org", user, fakeOrgs{admin: true, active: &dst}, fakeProjects{
			src: {OrgID: uuid.New(), IsCertManager: true}, dst: {OrgID: org, IsCertManager: true},
		}, src, 403, "Both projects must belong to your organization"},
		{"wrong type", user, fakeOrgs{admin: true, active: &dst}, fakeProjects{
			src: {OrgID: org}, dst: {OrgID: org, IsCertManager: true},
		}, src, 400, "Both source and destination must be Certificate Manager projects"},
		{"copy not ported", user, fakeOrgs{admin: true, active: &dst}, fakeProjects{
			src: {OrgID: org, IsCertManager: true}, dst: {OrgID: org, IsCertManager: true},
		}, src, 501, "Exporting a Certificate Manager project is not supported yet."},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			orgs := tc.orgs
			svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{Orgs: &orgs, Projects: tc.projs})
			_, err := svc.Export(t.Context(), tc.actor, tc.source)
			var e *errutil.Error
			require.ErrorAs(t, err, &e)
			require.Equal(t, tc.status, e.Status)
			require.Equal(t, tc.message, e.Message)
		})
	}
}
