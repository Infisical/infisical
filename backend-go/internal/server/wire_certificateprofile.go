package server

import (
	"context"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	policyservice "github.com/infisical/api/internal/domain/certificates/certificatepolicy/service"
	cphandler "github.com/infisical/api/internal/domain/certificates/certificateprofile/handler"
	cpservice "github.com/infisical/api/internal/domain/certificates/certificateprofile/service"
	cpstore "github.com/infisical/api/internal/domain/certificates/certificateprofile/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/services/kms"
)

const CertificateProfileName = "certificates/certificateprofile"

const pkiResourceCertificateProfile = "certificate-profile"

func init() {
	var handler *cphandler.Handler
	RegisterDomain(Domain{
		Name: CertificateProfileName,
		Build: func(ctx context.Context, w *Wiring) error {
			pool := pgtx.PoolConn(w.Infra.DB)
			svc := cpservice.New(ctx, w.Logger, &cpservice.Deps{
				Store: cpstore.NewPostgres(pool),
				Tx: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) cpservice.Stores {
					return cpservice.Stores{Profiles: cpstore.NewPostgres(conn), Grants: pkiResourceGrants{conn: conn, resourceType: pkiResourceCertificateProfile}}
				}),
				Permission: certificateProfilePermission{certificatePolicyPermission{w.Services.Platform.Permission}},
				Access: certificateProfileAccess{pkiResourceAccess{
					w: w, conn: pool, resourceType: pkiResourceCertificateProfile, label: "certificate profile",
				}},
				Applications: profileApplications{conn: pool},
				Projects:     projectOrgs{conn: pool},
				CAChains:     projectCAChains{w.Services.Platform.KMS},
				SiteURL:      w.Infra.Config.SiteURL,
			})
			handler = cphandler.New(svc, certManagerProjects{w}, projectAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager", handler.Register)
			w.Router.Route("/api/v1/pki", handler.RegisterDeprecated)
		},
	})
}

type certificateProfilePermission struct{ projects certificatePolicyPermission }

func (p certificateProfilePermission) CanRead(ctx context.Context, actor *auth.Identity, projectID, slug string) (bool, error) {
	ability, err := p.projects.ability(ctx, actor, projectID)
	if err != nil {
		return false, err
	}
	return gocasl.Can(ability, project.CertProfileActionRead, project.CertificateProfileSubject{Slug: slug}), nil
}

// AssertReadAny mirrors a CASL check on the subject type alone: conditional grants count, conditional denials do not.
func (p certificateProfilePermission) AssertReadAny(ctx context.Context, actor *auth.Identity, projectID string) error {
	ability, err := p.projects.ability(ctx, actor, projectID)
	if err != nil {
		return err
	}
	granted := false
	for _, rule := range gocasl.PossibleRulesFor(ability, project.CertProfileActionRead) {
		if rule.Inverted && len(rule.Conditions) == 0 && len(rule.Fields) == 0 {
			granted = false
			break
		}
		granted = granted || !rule.Inverted
	}
	if !granted {
		return errutil.Forbidden("You are not allowed to read on %s", project.SubCertificateProfiles).WithName("PermissionDenied")
	}
	return nil
}

func (p certificateProfilePermission) ReadableFilter(ctx context.Context, actor *auth.Identity, projectID string) (func(string) bool, error) {
	ability, err := p.projects.ability(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return func(slug string) bool {
		return gocasl.Can(ability, project.CertProfileActionRead, project.CertificateProfileSubject{Slug: slug})
	}, nil
}

type certificateProfileAccess struct{ resources pkiResourceAccess }

func (a certificateProfileAccess) AssertDelete(ctx context.Context, actor *auth.Identity, projectID string, profileID uuid.UUID, slug string) error {
	return a.resources.Assert(ctx, actor, projectID, profileID, slug, policyservice.ResourceDelete)
}

// TODO(port): pki-applications — application permissions are not ported, so reading a profile through an
// attached application is refused with 501 instead of being checked.
type profileApplications struct{ conn pgtx.Conn }

func (a profileApplications) AttachedNames(ctx context.Context, profileID uuid.UUID) ([]string, error) {
	rows, err := a.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT a.name FROM pki_application_profiles ap JOIN pki_applications a ON a.id = ap."applicationId"
		 WHERE ap."profileId" = @profileId`, pgx.NamedArgs{"profileId": profileID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find attached applications").WithErrf("profileApplications.AttachedNames(profile=%s): %w", profileID, err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find attached applications").WithErrf("profileApplications.AttachedNames(profile=%s): %w", profileID, err)
	}
	return names, nil
}

func (a profileApplications) CanReadAnyAttached(ctx context.Context, _ *auth.Identity, _ string, profileID uuid.UUID) (bool, error) {
	names, err := a.AttachedNames(ctx, profileID)
	if err != nil || len(names) == 0 {
		return false, err
	}
	return false, errutil.NotImplemented("Reading a certificate profile through an application is not supported yet.")
}

func (profileApplications) AttachedProfileIDs(context.Context, *auth.Identity, string, uuid.UUID) ([]uuid.UUID, error) {
	return nil, errutil.NotImplemented("Listing the certificate profiles of an application is not supported yet.")
}

type projectCAChains struct{ kms *kms.Service }

func (c projectCAChains) Decrypt(ctx context.Context, projectID string, encrypted []byte) (string, error) {
	pair, err := c.kms.CreateCipherPairWithProjectDataKey(ctx, projectID)
	if err != nil {
		return "", err
	}
	plain, err := pair.Decrypt(encrypted)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}
