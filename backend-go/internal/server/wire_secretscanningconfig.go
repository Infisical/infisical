package server

import (
	"context"
	"errors"
	"strings"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	confighandler "github.com/infisical/api/internal/domain/secretscanning/config/handler"
	configservice "github.com/infisical/api/internal/domain/secretscanning/config/service"
	configstore "github.com/infisical/api/internal/domain/secretscanning/config/store"
	instanceservice "github.com/infisical/api/internal/domain/secretscanning/instance/service"
	"github.com/infisical/api/internal/domain/secretscanning/scanner"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *confighandler.Handler
	RegisterDomain(Domain{
		Name: "secretscanning/config",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := configservice.New(ctx, w.Logger, &configservice.Deps{
				Store:      configstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission: secretScanningPermission{w.Services.Platform.Permission},
				Plan:       secretScanningPlan{w},
				Projects:   secretScanningProjects{w},
				Validator:  newSecretScanner(w),
			})
			handler = confighandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v2/secret-scanning", func(r *route.Router) { handler.Register(r) })
		},
	})
}

func newSecretScanner(w *Wiring) *scanner.Scanner {
	return scanner.New(scanner.Config{
		Timeout:       w.Infra.Config.SecretScanningScanTimeout,
		MemoryLimitMB: w.Infra.Config.SecretScanningMemoryLimitMB,
		CPUThreads:    w.Infra.Config.SecretScanningCPUThreads,
	})
}

// secretScanningPermission checks the secret scanning project subjects, which have no conditions.
type secretScanningPermission struct{ permission *permission.Service }

func (p secretScanningPermission) ability(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretScanning,
	})
	if err != nil {
		// TODO(port): permission-engine — TS names this denial; the shared service does not yet.
		var denied *errutil.Error
		if errors.As(err, &denied) && strings.HasPrefix(denied.Message, "You are not a member of this project") {
			return nil, denied.WithName("ProjectMembershipNotFound")
		}
		return nil, err
	}
	return result.Permission.Rules, nil
}

func (p secretScanningPermission) assert(ctx context.Context, actor *auth.Identity, projectID, action, subject string) error {
	ability, err := p.ability(ctx, actor, projectID)
	if err != nil {
		return err
	}
	return ability.Assert(action, subject, nil)
}

func (p secretScanningPermission) AssertConfigs(ctx context.Context, actor *auth.Identity, projectID string, action configservice.Action) error {
	return p.assert(ctx, actor, projectID, string(action), project.SubSecretScanningConfigs)
}

type secretScanningPlan struct{ w *Wiring }

func (p secretScanningPlan) HasSecretScanning(ctx context.Context, orgID string) bool {
	return Resolve[*licenseservice.Service](p.w, licenseServiceName).GetPlan(ctx, orgID).Has(licensemodels.FeatureSecretScanning)
}

type secretScanningProjects struct{ w *Wiring }

func (p secretScanningProjects) RequestProjectID(ctx context.Context, actor *auth.Identity, explicit, cookie string) (string, error) {
	return Resolve[*instanceservice.Service](p.w, SecretScanningInstanceServiceName).RequestProjectID(ctx, actor, explicit, cookie)
}
