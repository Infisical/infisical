package server

import (
	"context"

	"github.com/google/uuid"

	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	projectservice "github.com/infisical/api/internal/domain/platform/projects/service"
	readservice "github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/service"
	dashboardhandler "github.com/infisical/api/internal/domain/secretsmanager/secretsdashboard/handler"
	dashboardservice "github.com/infisical/api/internal/domain/secretsmanager/secretsdashboard/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	permsecretsvc "github.com/infisical/api/internal/platform/permission/secretmanager"
	secretsvc "github.com/infisical/api/internal/services/secretmanager/secret"
	secretfoldersvc "github.com/infisical/api/internal/services/secretmanager/secretfolder"
)

func init() {
	var handler *dashboardhandler.Handler
	RegisterDomain(Domain{
		Name: "secretsmanager/secretsdashboard",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := dashboardservice.New(ctx, w.Logger, &dashboardservice.Deps{
				Secrets: dashboardSecrets{permission: w.Services.Platform.Permission, secrets: w.Services.SecretManager.Secret},
				Keys: dashboardKeys{
					w: w, permission: w.Services.Platform.Permission,
					folders: w.Services.SecretManager.SecretFolder, secrets: w.Services.SecretManager.Secret,
				},
				Reads: dashboardReads{w},
				Audit: w.Services.Platform.AuditLog,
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

// dashboardKeys finds a shared key across environments through the legacy folder and secret services.
// TODO(port): secrets-crud. Use the secrets domain's getSecretKeyEnvironments once it is on the new layout.
type dashboardKeys struct {
	w          *Wiring
	permission *permission.Service
	folders    *secretfoldersvc.Service
	secrets    *secretsvc.Service
}

func (d dashboardKeys) SharedKeyEnvironments(ctx context.Context, actor *auth.Identity, q dashboardservice.KeyQuery) ([]string, error) {
	project, err := Resolve[*projectservice.Service](d.w, ProvidedProjects).FindProject(ctx, q.ProjectID)
	if err != nil {
		return nil, err
	}
	if project == nil {
		return nil, errutil.NotFound("Project with ID '%s' not found during bot lookup. Are you sure you are using the correct project ID?", q.ProjectID)
	}
	if project.Version() != projectmodels.VersionV3 {
		return nil, errutil.BadRequest("Project version does not support checking secret names")
	}
	result, err := d.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: q.ProjectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return nil, err
	}
	lookup, err := d.folders.LoadFolders(ctx, q.ProjectID, nil)
	if err != nil {
		return nil, err
	}
	envByFolder := map[uuid.UUID]string{}
	for _, env := range q.Environments {
		envID, ok := lookup.GetEnvIDBySlug(env)
		if !ok {
			continue
		}
		if folder, ok := lookup.GetByPath(envID, q.SecretPath); ok {
			envByFolder[folder.ID] = env
		}
	}
	if len(envByFolder) == 0 {
		return nil, nil
	}
	folderIDs := make([]uuid.UUID, 0, len(envByFolder))
	for id := range envByFolder {
		folderIDs = append(folderIDs, id)
	}
	matches, err := d.secrets.FindByFolderIds(ctx, folderIDs, nil, &secretsvc.FindByFolderIdsFilter{Keys: []string{q.SecretKey}})
	if err != nil {
		return nil, err
	}
	checker := permsecretsvc.NewSecretAccessChecker(result.Permission.Ability)
	var found []string
	for _, match := range matches {
		tags := make([]string, len(match.Tags))
		for i, tag := range match.Tags {
			tags[i] = tag.Slug
		}
		env := envByFolder[match.FolderID]
		if match.Type == "shared" && checker.CanDescribeSecret(env, q.SecretPath, q.SecretKey, tags) {
			found = append(found, env)
		}
	}
	return found, nil
}

type dashboardReads struct{ w *Wiring }

func (d dashboardReads) RecordRead(ctx context.Context, actor *auth.Identity, projectID string, secretIDs []string) {
	reads := Resolve[*readservice.Service](d.w, ProvidedSecretReadActivity)
	reads.RecordRead(ctx, readservice.Reader{ActorType: string(actor.Actor), ActorID: actor.ActorID.String(), ProjectID: projectID}, secretIDs, false)
}
