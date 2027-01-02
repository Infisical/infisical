package server

import (
	"context"
	"time"

	"github.com/google/uuid"

	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	githubclient "github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/github"
	githuborgsynchandler "github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/handler"
	githuborgsyncservice "github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/service"
	githuborgsyncstore "github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/store"
	ssoservice "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// GithubOrgSync is the name other domains Resolve for an org's GitHub organization sync
// (*githuborgsyncservice.Service).
const GithubOrgSync = "platform/userfederation/githuborgsync"

func init() {
	var handler *githuborgsynchandler.Handler
	RegisterDomain(Domain{
		Name: GithubOrgSync,
		Build: func(ctx context.Context, w *Wiring) error {
			// GitHub's API is a fixed public host, so nothing internal is ever allowed.
			github := githubclient.New(egress.Policy{}.HTTPClient(30*time.Second), "https://api.github.com")
			svc := githuborgsyncservice.New(ctx, w.Logger, &githuborgsyncservice.Deps{
				Store:      githuborgsyncstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission: githubOrgSyncPermission{w.Services.Platform.Permission},
				License:    githubOrgSyncLicense{w},
				Cipher:     githubOrgSyncCipher{w},
				Github:     github,
			})
			Provide(w, GithubOrgSync, svc)
			handler = githuborgsynchandler.New(svc, githubOrgSyncTelemetry{w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/github-org-sync-config", handler.Register)
		},
	})
}

type githubOrgSyncPermission struct{ permission *permission.Service }

func (p githubOrgSyncPermission) AssertGithubOrgSync(ctx context.Context, actor *auth.Identity, action githuborgsyncservice.Action) error {
	return ssoOrgPermission(p).AssertRootOrg(ctx, actor, actor.OrgID, ssoservice.Access(string(action)+" github-org-sync"))
}

func (p githubOrgSyncPermission) AssertManualSync(ctx context.Context, actor *auth.Identity) error {
	return ssoOrgPermission(p).AssertRootOrg(ctx, actor, actor.OrgID, ssoservice.Access("edit github-org-sync-manual"))
}

// The adapters below resolve per call: domain build order is undefined.
type githubOrgSyncLicense struct{ w *Wiring }

func (l githubOrgSyncLicense) GetPlan(ctx context.Context, orgID uuid.UUID) *licensemodels.Plan {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName).GetPlan(ctx, orgID.String())
}

type githubOrgSyncCipher struct{ w *Wiring }

func (c githubOrgSyncCipher) Encrypt(ctx context.Context, orgID uuid.UUID, plaintext []byte) ([]byte, error) {
	cipher, err := Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}
	return cipher.Encrypt(plaintext)
}

func (c githubOrgSyncCipher) Decrypt(ctx context.Context, orgID uuid.UUID, ciphertext []byte) ([]byte, error) {
	cipher, err := Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}
	return cipher.Decrypt(ciphertext)
}

type githubOrgSyncTelemetry struct{ w *Wiring }

func (t githubOrgSyncTelemetry) Record(ctx context.Context, event string, properties map[string]any) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return
	}
	Resolve[*telemetryservice.Service](t.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.Event(event), DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: actor.OrgID.String(), OrganizationName: actor.OrgName, Properties: properties,
	})
}
