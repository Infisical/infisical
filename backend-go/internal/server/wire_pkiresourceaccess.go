package server

import (
	"context"

	"github.com/google/uuid"

	pkiappmodels "github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	rahandler "github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/handler"
	ramodels "github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/models"
	raservice "github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/service"
	rastore "github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/store"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/projectid"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// PkiResourceAccessServiceName publishes the resource access service, whose Permission every route on a
// certificate authority, certificate policy or certificate profile checks.
const PkiResourceAccessServiceName = "certificates/pkiresourceaccess"

func init() {
	var handler *rahandler.Handler
	RegisterDomain(Domain{
		Name: PkiResourceAccessServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := raservice.New(ctx, w.Logger, &raservice.Deps{
				Store:     rastore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx:        pgtx.NewRunner(w.Infra.DB, rastore.NewPostgres),
				Directory: pkiResourceDirectory{pkiAppMemberDirectory{db: w.Infra.DB}},
				Events:    pkiResourceEvents{w},
			})
			Provide(w, PkiResourceAccessServiceName, svc)
			resolver := certManagerProjects{db: w.Infra.DB}
			handler = rahandler.New(svc, pkiAppRecorder{w}, projectid.InjectCertManager(resolver, httpx.NewErrorWriter(w.Logger).Write))
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager/resource-access", handler.Register)
		},
	})
}

// pkiResourceDirectory reads grantees the same way application members are read.
type pkiResourceDirectory struct{ members pkiAppMemberDirectory }

func (d pkiResourceDirectory) Details(ctx context.Context, kind ramodels.MemberKind, ids []uuid.UUID) (map[uuid.UUID]ramodels.Details, error) {
	found, err := d.members.Details(ctx, pkiappmodels.MemberKind(kind), ids)
	if err != nil {
		return nil, err
	}
	details := make(map[uuid.UUID]ramodels.Details, len(found))
	for id, m := range found {
		details[id] = ramodels.Details{Kind: kind, Name: m.Name, Email: m.Email, Username: m.Username, AuthMethod: m.AuthMethod, Slug: m.Slug}
	}
	return details, nil
}

type pkiResourceEvents struct{ w *Wiring }

func (e pkiResourceEvents) MembershipRemoved(ctx context.Context, tx *pgtx.Tx, scope ramodels.Scope, removed ramodels.Membership) error {
	return groupAccessEvents{e.w}.Emit(ctx, tx, []accessservice.Event{{
		ID: uuid.New(), Type: "com.infisical.access-control.membership.removed.v1",
		Data: map[string]any{
			"membershipId": removed.ID, "scope": "resource", "orgId": scope.OrgID, "projectId": scope.ProjectID,
			"resourceType": string(scope.ResourceType), "resourceId": scope.ResourceID,
			"actorType": string(removed.Kind), "actorId": removed.ActorID,
		},
	}})
}
