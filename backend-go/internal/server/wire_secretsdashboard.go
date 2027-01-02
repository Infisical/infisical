package server

import (
	"context"

	readservice "github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/service"
	dashboardhandler "github.com/infisical/api/internal/domain/secretsmanager/secretsdashboard/handler"
	dashboardservice "github.com/infisical/api/internal/domain/secretsmanager/secretsdashboard/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	permsecretsvc "github.com/infisical/api/internal/platform/permission/secretmanager"
	secretsvc "github.com/infisical/api/internal/services/secretmanager/secret"
)

func init() {
	var handler *dashboardhandler.Handler
	RegisterDomain(Domain{
		Name: "secretsmanager/secretsdashboard",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := dashboardservice.New(ctx, w.Logger, &dashboardservice.Deps{
				Secrets: dashboardSecrets{permission: w.Services.Platform.Permission, secrets: w.Services.SecretManager.Secret},
				Reads:   dashboardReads{w},
				Audit:   w.Services.Platform.AuditLog,
			})
			handler = dashboardhandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/dashboard", handler.RegisterDashboard)
			w.Router.Route("/api/v1/secrets", handler.RegisterSecretAccessList)
		},
	})
}

// dashboardSecrets reads secrets through the Go secret service the v3/v4 secret routes use.
// TODO(port): secrets-crud. Call the secrets domain's getSecretByNameRaw once it is on the new layout,
// which also checks the org budget and takes a read slot when the search reaches the imports.
type dashboardSecrets struct {
	permission *permission.Service
	secrets    *secretsvc.Service
}

func (d dashboardSecrets) SecretValue(ctx context.Context, actor *auth.Identity, q dashboardservice.SecretQuery) (*dashboardservice.Secret, error) {
	result, err := d.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: q.ProjectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return nil, err
	}
	opts := &secretsvc.GetSecretByNameOpts{
		ProjectID: q.ProjectID, Environment: q.Environment, SecretPath: q.SecretPath, SecretName: q.SecretKey,
		SecretType: "shared", IncludeImports: true,
	}
	if q.Personal {
		opts.SecretType = "personal"
		userID := actor.ActorID
		opts.UserID = &userID
	}
	found, err := d.secrets.GetSecretByName(ctx, opts)
	if err != nil {
		return nil, err
	}
	secret := found.Secret
	tags := make([]string, len(secret.Secret.Tags))
	for i, tag := range secret.Secret.Tags {
		tags[i] = tag.Slug
	}
	checker := permsecretsvc.NewSecretAccessChecker(result.Permission.Ability)
	if !checker.CanDescribeSecret(secret.Environment, secret.SecretPath, secret.Secret.Key, tags) {
		return nil, errutil.Forbidden("Permission denied to access this secret")
	}
	if !checker.CanReadSecretValue(secret.Environment, secret.SecretPath, secret.Secret.Key, tags) {
		return nil, errutil.Forbidden("Read value denied")
	}
	return &dashboardservice.Secret{ID: secret.Secret.ID.String(), Value: secret.RawValue}, nil
}

type dashboardReads struct{ w *Wiring }

func (d dashboardReads) RecordRead(ctx context.Context, actor *auth.Identity, projectID string, secretIDs []string) {
	reads := Resolve[*readservice.Service](d.w, ProvidedSecretReadActivity)
	reads.RecordRead(ctx, readservice.Reader{ActorType: string(actor.Actor), ActorID: actor.ActorID.String(), ProjectID: projectID}, secretIDs, false)
}
