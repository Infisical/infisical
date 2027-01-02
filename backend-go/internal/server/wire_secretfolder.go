package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	eventservice "github.com/infisical/api/internal/domain/platform/events/service"
	folderaccessstore "github.com/infisical/api/internal/domain/platform/folderaccess/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	commitmodels "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
	commitservice "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/service"
	foldershandler "github.com/infisical/api/internal/domain/secretsmanager/secretfolder/handler"
	foldermodels "github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
	foldersservice "github.com/infisical/api/internal/domain/secretsmanager/secretfolder/service"
	foldersstore "github.com/infisical/api/internal/domain/secretsmanager/secretfolder/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/gocasl"
)

const secretFolderServiceName = "secretsmanager/secretfolder"

func init() {
	var handler *foldershandler.Handler
	RegisterDomain(Domain{
		Name: secretFolderServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			counters := keystore.NewPgKeyValueStore(db, w.Logger)
			svc := foldersservice.New(ctx, w.Logger, &foldersservice.Deps{
				Folders: foldersstore.NewPostgres(pgtx.PoolConn(db)),
				Tx: pgtx.NewRunner(db, func(c pgtx.Conn) foldersservice.Stores {
					return foldersservice.Stores{Folders: foldersstore.NewPostgres(c), Guards: folderGuards{c}}
				}),
				Permission:   folderPermission{w.Services.Platform.Permission},
				Environments: folderEnvironments{db},
				Projects:     folderProjects{db},
				Limits:       folderLimits{w},
				Commits:      folderCommits{w},
				Events:       folderEvents{w},
				Caches: folderCaches{
					secrets: secretCache{db: db, keyStore: w.Infra.KeyStore},
					grants:  folderaccessstore.NewPostgres(pgtx.PoolConn(db), counters),
				},
			})
			Provide(w, secretFolderServiceName, svc)
			handler = foldershandler.New(svc, folderAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v2/folders", handler.RegisterV2)
			w.Router.Route("/api/v1/folders", handler.RegisterV1)
		},
	})
}

var folderActions = map[foldersservice.Action]gocasl.ActionFor[project.SecretFolderSubject]{
	foldersservice.ActionCreate: project.SecretFolderActionCreate,
	foldersservice.ActionEdit:   project.SecretFolderActionEdit,
	foldersservice.ActionDelete: project.SecretFolderActionDelete,
}

type folderPermission struct{ permission *permission.Service }

func (p folderPermission) ProjectAbility(ctx context.Context, actor *auth.Identity, projectID string) (foldersservice.Ability, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return nil, err
	}
	return folderAbility{result.Permission.Ability}, nil
}

type folderAbility struct{ ability *gocasl.Ability }

func (a folderAbility) Can(action foldersservice.Action, environment, secretPath string) bool {
	return gocasl.Can(a.ability, folderActions[action], project.SecretFolderSubject{Environment: environment, SecretPath: secretPath})
}

// DeniedByRule mirrors CASL relevantRuleFor(...)?.inverted: the first matching rule decides.
func (a folderAbility) DeniedByRule(action foldersservice.Action, environment, secretPath string) bool {
	for _, rule := range gocasl.RulesFor(a.ability, folderActions[action], project.SecretFolderSubject{Environment: environment, SecretPath: secretPath}) {
		if rule.Matched {
			return rule.Inverted
		}
	}
	return false
}

func (a folderAbility) CanReadChangeRequests() bool {
	return gocasl.Can(a.ability, project.SecretApprovalRequestActionRead, project.SecretApprovalRequestSubject{})
}

// TODO(port): project-environments — replace with the environment service once it exposes lookups by slug and id.
type folderEnvironments struct{ db pg.DB }

func (e folderEnvironments) find(ctx context.Context, where string, args pgx.NamedArgs) (*foldersservice.Environment, error) {
	var env foldersservice.Environment
	err := e.db.Replica().QueryRow(ctx, `SELECT id, "projectId", name, slug FROM project_environments WHERE `+where, args).
		Scan(&env.ID, &env.ProjectID, &env.Name, &env.Slug)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find environment").WithErrf("folderEnvironments.find: %w", err)
	}
	return &env, nil
}

func (e folderEnvironments) FindBySlug(ctx context.Context, projectID, slug string) (*foldersservice.Environment, error) {
	return e.find(ctx, `"projectId" = @projectId AND slug = @slug`, pgx.NamedArgs{"projectId": projectID, "slug": slug})
}

func (e folderEnvironments) FindByID(ctx context.Context, id uuid.UUID) (*foldersservice.Environment, error) {
	return e.find(ctx, `id = @id`, pgx.NamedArgs{"id": id})
}

type folderLimits struct{ w *Wiring }

func (l folderLimits) FolderCapacity(ctx context.Context, orgID uuid.UUID) (foldersservice.Capacity, error) {
	return folderCapacity{Resolve[*licenseservice.Service](l.w, licenseServiceName).GetResourceLimits(ctx, orgID.String())}, nil
}

type folderCapacity struct{ limits licensemodels.ResourceLimits }

func (c folderCapacity) AssertWithin(used, adding int, describe func(max int) string) error {
	return c.limits.AssertWithin(licensemodels.ResourceFoldersPerEnvironment, used, adding, describe)
}

// folderCommits resolves the commit service on use: it is built independently of this domain.
type folderCommits struct{ w *Wiring }

func (c folderCommits) Record(ctx context.Context, tx *pgtx.Tx, commit foldermodels.Commit) error {
	changes := make([]commitmodels.Change, len(commit.Changes))
	for i, ch := range commit.Changes {
		switch {
		case ch.Type == foldermodels.ChangeDelete && ch.DeletedFolderID != nil:
			changes[i] = commitmodels.DeleteFolder(ch.FolderVersionID, *ch.DeletedFolderID)
		case ch.Type == foldermodels.ChangeDelete:
			versionID := ch.FolderVersionID
			changes[i] = commitmodels.Change{Type: commitmodels.ChangeDelete, FolderVersionID: &versionID}
		default:
			changes[i] = commitmodels.AddFolder(ch.FolderVersionID, ch.IsUpdate)
		}
	}
	_, err := Resolve[*commitservice.Service](c.w, FolderCommitServiceName).Create(ctx, tx, commitservice.CreateInput{
		ActorType: commit.Actor.Type, ActorID: commit.Actor.ID, Message: commit.Message, FolderID: commit.FolderID, Changes: changes,
	})
	return err
}

type folderEvents struct{ w *Wiring }

func (e folderEvents) FoldersModified(ctx context.Context, tx *pgtx.Tx, events []foldersservice.FolderModified) error {
	inputs := make([]eventmodels.Input, 0, len(events))
	for _, ev := range events {
		data := map[string]any{
			"folderId": ev.FolderID, "projectId": ev.ProjectID, "environment": ev.Environment,
			"secretPath": ev.SecretPath, "modificationType": string(ev.Type),
		}
		if ev.PreviousSecretPath != "" {
			data["previous"] = map[string]any{"secretPath": ev.PreviousSecretPath}
		}
		inputs = append(inputs, eventmodels.Input{ID: uuid.New(), Type: "com.infisical.secrets.folder.modified.v1", Data: data})
	}
	return Resolve[*eventservice.Service](e.w, ProvidedEvents).EmitIn(ctx, tx, inputs)
}

type folderCaches struct {
	secrets secretCache
	grants  folderaccessstore.Store
}

func (c folderCaches) InvalidateSecrets(ctx context.Context, projectID string) error {
	return c.secrets.InvalidateProject(ctx, projectID)
}

func (c folderCaches) InvalidateFolderGrants(ctx context.Context, projectID string) error {
	return c.grants.BumpFolderVersion(ctx, projectID)
}

// TODO(port): secret-change-requests, secrets, dynamic-secrets — guards read those tables directly.
type folderGuards struct{ conn pgtx.Conn }

func (g folderGuards) FolderIDsWithOpenChangeRequests(ctx context.Context, folderIDs []uuid.UUID) ([]uuid.UUID, error) {
	rows, err := g.conn.Reader(pgtx.Primary).Query(ctx, `SELECT DISTINCT scr."folderId" FROM secret_change_requests scr
		JOIN approval_requests ar ON ar.id = scr."approvalRequestId"
		WHERE scr."folderId" = ANY(@ids) AND ar.status = 'open'`, pgx.NamedArgs{"ids": folderIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find change requests").WithErrf("folderGuards.FolderIDsWithOpenChangeRequests: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find change requests").WithErrf("folderGuards.FolderIDsWithOpenChangeRequests: %w", err)
	}
	return ids, nil
}

func (g folderGuards) HoldsSecrets(ctx context.Context, folderID uuid.UUID) (bool, error) {
	var holds bool
	err := g.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM secrets_v2 WHERE "folderId" = @id)
		OR EXISTS (SELECT 1 FROM dynamic_secrets WHERE "folderId" = @id)`, pgx.NamedArgs{"id": folderID}).Scan(&holds)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find folder contents").WithErrf("folderGuards.HoldsSecrets: %w", err)
	}
	return holds, nil
}

type folderAudit struct{ audit *auditlog.Service }

func (a folderAudit) Record(ctx context.Context, actor *auth.Identity, projectID string, event auditlog.EventType, metadata map[string]any) {
	a.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: auditlog.Event{Type: event, Metadata: metadata}})
}

// TODO(port): projects — replace with the project service once it exposes a lookup by slug.
type folderProjects struct{ db pg.DB }

func (p folderProjects) FindIDBySlug(ctx context.Context, orgID uuid.UUID, slug string) (string, error) {
	var id string
	err := p.db.Replica().QueryRow(ctx, `SELECT id FROM projects WHERE slug = @slug AND "orgId" = @orgId`,
		pgx.NamedArgs{"slug": slug, "orgId": orgID}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find project").WithErrf("server.folderProjects(slug=%s): %w", slug, err)
	}
	return id, nil
}
