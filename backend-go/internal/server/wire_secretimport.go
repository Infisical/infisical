package server

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	eventservice "github.com/infisical/api/internal/domain/platform/events/service"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	foldermodels "github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
	foldersstore "github.com/infisical/api/internal/domain/secretsmanager/secretfolder/store"
	importshandler "github.com/infisical/api/internal/domain/secretsmanager/secretimport/handler"
	importmodels "github.com/infisical/api/internal/domain/secretsmanager/secretimport/models"
	importsservice "github.com/infisical/api/internal/domain/secretsmanager/secretimport/service"
	importsstore "github.com/infisical/api/internal/domain/secretsmanager/secretimport/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/picomatch"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/permission/secretmanager"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/gocasl"
)

const secretImportServiceName = "secretsmanager/secretimport"

func init() {
	var handler *importshandler.Handler
	RegisterDomain(Domain{
		Name: secretImportServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			folders := importFolders{folders: foldersstore.NewPostgres(pgtx.PoolConn(db)), envs: importEnvironments{folderEnvironments{db}}}
			svc := importsservice.New(ctx, w.Logger, &importsservice.Deps{
				Imports: importsstore.NewPostgres(pgtx.PoolConn(db)),
				Tx: pgtx.NewRunner(db, func(c pgtx.Conn) importsservice.Stores {
					return importsservice.Stores{
						Imports:  importsstore.NewPostgres(c),
						Folders:  importTxFolders{folders: foldersstore.NewPostgres(c), conn: c},
						Policies: secretChangePolicies{c},
					}
				}),
				Permission:   importPermission{w.Services.Platform.Permission},
				Environments: folders.envs,
				Folders:      folders,
				Projects:     importProjects{db},
				Limits:       importLimits{w},
				Events:       importEvents{w},
				Caches:       folderCaches{secrets: secretCache{db: db, keyStore: w.Infra.KeyStore}},
				Syncs:        secretSyncQueue{w},

				SourceFolders: importSourceFolders{foldersstore.NewPostgres(pgtx.PoolConn(db))},
				Secrets:       importSecrets{db},
				Ciphers:       importCiphers{w},
				CrossProject:  importCrossProject{db: db, w: w},
				ReadLimits:    importReadLimits{w},
			})
			handler = importshandler.New(svc, folderAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v2/secret-imports", handler.RegisterV2)
			w.Router.Route("/api/v1/secret-imports", handler.RegisterV1)
		},
	})
}

var importActions = map[importsservice.Action]gocasl.ActionFor[project.SecretImportSubject]{
	importsservice.ActionRead:   project.SecretImportActionRead,
	importsservice.ActionCreate: project.SecretImportActionCreate,
	importsservice.ActionEdit:   project.SecretImportActionEdit,
	importsservice.ActionDelete: project.SecretImportActionDelete,
}

type importPermission struct{ permission *permission.Service }

func (p importPermission) ProjectAbility(ctx context.Context, actor *auth.Identity, projectID string) (importsservice.Ability, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return nil, err
	}
	return importAbility{result.Permission.Ability}, nil
}

type importAbility struct{ ability *gocasl.Ability }

func (a importAbility) Can(action importsservice.Action, environment, secretPath string) bool {
	return gocasl.Can(a.ability, importActions[action], project.SecretImportSubject{Environment: environment, SecretPath: secretPath})
}

func (a importAbility) CanReadSecretValue(environment, secretPath, key string, tagSlugs []string) bool {
	return secretmanager.NewSecretAccessChecker(a.ability).CanReadSecretValue(environment, secretPath, key, tagSlugs)
}

func (a importAbility) CanDescribeSecrets(environment, secretPath string) bool {
	return secretmanager.NewSecretAccessChecker(a.ability).CanDescribeSecret(environment, secretPath, "", nil)
}

// TODO(port): project-environments — replace with the environment service once it exposes lookups by slug and id.
type importEnvironments struct{ envs folderEnvironments }

func (e importEnvironments) FindBySlug(ctx context.Context, projectID, slug string) (*importsservice.Environment, error) {
	env, err := e.envs.FindBySlug(ctx, projectID, slug)
	if err != nil || env == nil {
		return nil, err
	}
	return &importsservice.Environment{ID: env.ID, ProjectID: env.ProjectID, Name: env.Name, Slug: env.Slug}, nil
}

func (e importEnvironments) FindByID(ctx context.Context, id uuid.UUID) (*importsservice.Environment, error) {
	env, err := e.envs.FindByID(ctx, id)
	if err != nil || env == nil {
		return nil, err
	}
	return &importsservice.Environment{ID: env.ID, ProjectID: env.ProjectID, Name: env.Name, Slug: env.Slug}, nil
}

type importFolders struct {
	folders foldersstore.Store
	envs    importEnvironments
}

func (f importFolders) FindByPath(ctx context.Context, projectID, environment, secretPath string) (*importsservice.Folder, error) {
	env, err := f.envs.FindBySlug(ctx, projectID, environment)
	if err != nil || env == nil {
		return nil, err
	}
	segments, err := foldermodels.ParseSecretPath(secretPath)
	if err != nil {
		return nil, nil
	}
	all, err := f.folders.ListByEnv(ctx, env.ID)
	if err != nil {
		return nil, err
	}
	folder := foldermodels.NewTree(all).Resolve(segments)
	if folder == nil {
		return nil, nil
	}
	return &importsservice.Folder{ID: folder.ID(), Environment: *env, Path: importmodels.CanonicalPath(secretPath)}, nil
}

func (f importFolders) FindByID(ctx context.Context, id uuid.UUID) (*importsservice.Folder, error) {
	folder, err := f.folders.FindByID(ctx, id)
	if err != nil || folder == nil {
		return nil, err
	}
	env, err := f.envs.FindByID(ctx, folder.EnvID())
	if err != nil || env == nil {
		return nil, err
	}
	all, err := f.folders.ListByEnv(ctx, env.ID)
	if err != nil {
		return nil, err
	}
	path, err := foldermodels.NewTree(all).Path(id)
	if err != nil {
		return nil, errutil.NotFound("Folder with ID '%s' in project with ID %s not found", id, env.ProjectID)
	}
	return &importsservice.Folder{ID: id, Environment: *env, Path: path}, nil
}

type importTxFolders struct {
	folders foldersstore.Store
	conn    pgtx.Conn
}

func (f importTxFolders) LockForUpdate(ctx context.Context, ids []uuid.UUID) error {
	return f.folders.LockForUpdate(ctx, ids)
}

func (f importTxFolders) PathOf(ctx context.Context, _ string, folderID uuid.UUID) (string, bool, error) {
	folder, err := f.folders.FindByID(ctx, folderID)
	if err != nil || folder == nil {
		return "", false, err
	}
	all, err := f.folders.ListByEnv(ctx, folder.EnvID())
	if err != nil {
		return "", false, err
	}
	path, err := foldermodels.NewTree(all).Path(folderID)
	if err != nil {
		return "", false, nil
	}
	return path, true, nil
}

func (f importTxFolders) DeleteAt(ctx context.Context, projectID, environment, secretPath string) (*uuid.UUID, error) {
	var envID uuid.UUID
	err := f.conn.Writer().QueryRow(ctx, `SELECT id FROM project_environments WHERE "projectId" = @projectId AND slug = @slug`,
		pgx.NamedArgs{"projectId": projectID, "slug": environment}).Scan(&envID)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find environment").WithErrf("importTxFolders.DeleteAt: %w", err)
	}
	segments, err := foldermodels.ParseSecretPath(secretPath)
	if err != nil {
		return nil, nil
	}
	all, err := f.folders.ListByEnv(ctx, envID)
	if err != nil {
		return nil, err
	}
	folder := foldermodels.NewTree(all).Resolve(segments)
	if folder == nil {
		return nil, nil
	}
	if _, err := f.folders.Delete(ctx, folder.ID()); err != nil {
		return nil, err
	}
	id := folder.ID()
	return &id, nil
}

// TODO(port): approvals — replace with the secret change policy service once it is ported.
type secretChangePolicies struct{ conn pgtx.Conn }

type secretChangePolicyPath struct {
	id        uuid.UUID
	createdAt time.Time
	path      string
	policy    importsservice.Policy
}

// SecretChangePolicy is resolvePolicyForPath: a policy matching the path as stored beats one that
// matches only once normalized, then exact paths beat globs, which beat environment-wide policies.
func (p secretChangePolicies) SecretChangePolicy(ctx context.Context, projectID, environment, secretPath string) (*importsservice.Policy, error) {
	rows, err := p.conn.Reader(pgtx.Primary).Query(ctx, `SELECT ap.id, ap.name, ap."createdAt", pse."secretPath",
			COALESCE((ap.constraints->'constraints'->>'enforceOnSecretImports')::boolean, false)
		FROM approval_policies ap
		JOIN approval_policy_secret_environments pse ON pse."policyId" = ap.id
		JOIN project_environments e ON e.id = pse."envId" AND e."deleteAfter" IS NULL
		WHERE ap.type = 'secret-change' AND e."projectId" = @projectId AND e.slug = @slug`,
		pgx.NamedArgs{"projectId": projectID, "slug": environment})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret change policies").WithErrf("secretChangePolicies: %w", err)
	}
	defer rows.Close()
	var candidates []secretChangePolicyPath
	for rows.Next() {
		var c secretChangePolicyPath
		if err := rows.Scan(&c.id, &c.policy.Name, &c.createdAt, &c.path, &c.policy.EnforceOnSecretImports); err != nil {
			return nil, errutil.DatabaseErr("Failed to find secret change policies").WithErrf("secretChangePolicies: %w", err)
		}
		candidates = append(candidates, c)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret change policies").WithErrf("secretChangePolicies: %w", err)
	}

	target := importmodels.CanonicalPath(strings.TrimSuffix(secretPath, "/"))
	type match struct {
		secretChangePolicyPath
		asStored bool
	}
	var matches []match
	for _, c := range candidates {
		asStored := c.path == "" || picomatch.IsMatch(target, c.path)
		if asStored || picomatch.IsMatch(target, canonicalPathPattern(c.path)) {
			matches = append(matches, match{c, asStored})
		}
	}
	if len(matches) == 0 {
		return nil, nil
	}
	sort.SliceStable(matches, func(i, j int) bool {
		a, b := matches[i], matches[j]
		if a.asStored != b.asStored {
			return a.asStored
		}
		if sa, sb := policyPathScore(a.path), policyPathScore(b.path); sa != sb {
			return sa > sb
		}
		if !a.createdAt.Equal(b.createdAt) {
			return a.createdAt.Before(b.createdAt)
		}
		return a.id.String() < b.id.String()
	})
	return &matches[0].policy, nil
}

func policyPathScore(p string) int {
	switch {
	case p == "":
		return 0
	case strings.ContainsAny(p, "*?[]{}"):
		return 1
	default:
		return 2
	}
}

// canonicalPathPattern is canonicalizeSecretPathPattern.
func canonicalPathPattern(pattern string) string {
	normalized := strings.TrimSuffix(cleanPattern(pattern), "/")
	if normalized == "" {
		normalized = "/"
	}
	if c := normalized[0]; c == '-' || c == '_' || (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') {
		return "/" + normalized
	}
	return normalized
}

func cleanPattern(p string) string {
	for strings.Contains(p, "//") {
		p = strings.ReplaceAll(p, "//", "/")
	}
	return p
}

// TODO(port): projects — replace with the project service's upgrade check once it is ported.
type importProjects struct{ db pg.DB }

func (p importProjects) AssertWritable(ctx context.Context, projectID string) error {
	var version int
	var upgradeStatus *string
	err := p.db.Replica().QueryRow(ctx, `SELECT version, "upgradeStatus" FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).
		Scan(&version, &upgradeStatus)
	if err == pgx.ErrNoRows {
		return errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	if err != nil {
		return errutil.DatabaseErr("Failed to find project").WithErrf("importProjects.AssertWritable: %w", err)
	}
	if upgradeStatus != nil && *upgradeStatus == "IN_PROGRESS" && version == 1 {
		return errutil.BadRequest("Project is currently being upgraded, and secrets cannot be written. Please try again")
	}
	return nil
}

type importLimits struct{ w *Wiring }

func (l importLimits) ImportCapacity(ctx context.Context, orgID uuid.UUID) (importsservice.Capacity, error) {
	return importCapacity{Resolve[*licenseservice.Service](l.w, licenseServiceName).GetResourceLimits(ctx, orgID.String())}, nil
}

type importCapacity struct{ limits licensemodels.ResourceLimits }

func (c importCapacity) AssertWithin(used, adding int, describe func(max int) string) error {
	return c.limits.AssertWithin(licensemodels.ResourceImportsPerFolder, used, adding, describe)
}

type importEvents struct{ w *Wiring }

func (e importEvents) ImportModified(ctx context.Context, tx *pgtx.Tx, ev importsservice.ImportModified) error {
	return Resolve[*eventservice.Service](e.w, ProvidedEvents).EmitIn(ctx, tx, []eventmodels.Input{{
		ID: uuid.New(), Type: "com.infisical.secrets.secret-import.modified.v1",
		Data: map[string]any{
			"secretImportId": ev.ImportID, "projectId": ev.ProjectID, "environment": ev.Environment,
			"secretPath": ev.SecretPath, "modificationType": string(ev.Type),
		},
	}})
}

func (e importEvents) FolderDeleted(ctx context.Context, tx *pgtx.Tx, ev importsservice.FolderDeleted) error {
	return Resolve[*eventservice.Service](e.w, ProvidedEvents).EmitIn(ctx, tx, []eventmodels.Input{{
		ID: uuid.New(), Type: "com.infisical.secrets.folder.modified.v1",
		Data: map[string]any{
			"folderId": ev.FolderID, "projectId": ev.ProjectID, "environment": ev.Environment,
			"secretPath": ev.SecretPath, "modificationType": "deleted",
		},
	}})
}

// TODO(port): secrets — move to the secret queue service once it is ported; this enqueues the job the
// TS secretQueueService.syncSecrets does.
type secretSyncQueue struct{ w *Wiring }

const secretSyncDebounce = 3 * time.Second

func (q secretSyncQueue) SyncSecrets(ctx context.Context, req importsservice.SyncRequest) error {
	dedupeKey := fmt.Sprintf("secret-queue-dedupe-%s-%s", req.Environment.Slug, req.SecretPath)
	window := time.Now().UnixMilli() / secretSyncDebounce.Milliseconds()
	jobID := fmt.Sprintf("secret-queue-sync_%s_%s_%s_%d", req.ProjectID, req.Environment.Slug, req.SecretPath, window)
	jobID = strings.Replace(strings.Replace(jobID, "/", "-", 1), ":", "-", 1)
	payload := map[string]any{
		"secretPath": req.SecretPath, "projectId": req.ProjectID, "orgId": req.Actor.OrgID,
		"environmentSlug": req.Environment.Slug, "environmentName": req.Environment.Name,
		"actor": req.Actor.Actor, "actorId": req.Actor.ActorID,
		"events": []map[string]any{{
			"type": "secret:import-mutation", "projectId": req.ProjectID, "secretPath": req.SecretPath, "environment": req.Environment.Slug,
		}},
		"_deDupeQueue": map[string]bool{dedupeKey: true}, "_deDupeReplicationQueue": map[string]bool{dedupeKey: true}, "_depth": 1,
	}
	return Resolve[queue.Queue](q.w, ProvidedQueue).Enqueue(ctx, queue.QueueSecretSync, queue.JobSecretSync, payload, queue.JobOptions{
		JobID: jobID, Delay: secretSyncDebounce, Attempts: 5,
		Backoff: &queue.Backoff{Type: queue.BackoffExponential, Delay: 3 * time.Second},
	})
}

type importSourceFolders struct{ folders foldersstore.Store }

func (f importSourceFolders) FindManyByPath(ctx context.Context, lookups []importsservice.PathLookup) ([]*uuid.UUID, error) {
	trees := map[uuid.UUID]*foldermodels.Tree{}
	out := make([]*uuid.UUID, len(lookups))
	for i, l := range lookups {
		tree, ok := trees[l.EnvID]
		if !ok {
			all, err := f.folders.ListByEnv(ctx, l.EnvID)
			if err != nil {
				return nil, err
			}
			tree = foldermodels.NewTree(all)
			trees[l.EnvID] = tree
		}
		segments, err := foldermodels.ParseSecretPath(l.Path)
		if err != nil {
			continue
		}
		if folder := tree.Resolve(segments); folder != nil {
			id := folder.ID()
			out[i] = &id
		}
	}
	return out, nil
}

// TODO(port): secrets — replace with the secrets service once it exposes shared secrets by folder.
type importSecrets struct{ db pg.DB }

func (s importSecrets) SharedSecrets(ctx context.Context, folderIDs []uuid.UUID) ([]importsservice.SharedSecret, error) {
	rows, err := s.db.Replica().Query(ctx, `SELECT s.id, s."folderId", s.version, s.type, s.key, s."encryptedValue", s."encryptedComment",
		s."skipMultilineEncoding", s."createdAt", s."updatedAt",
		COALESCE((SELECT array_agg(t.slug ORDER BY t."createdAt", t.id) FROM secret_v2_tag_junction j
			JOIN secret_tags t ON t.id = j."secret_tagsId" WHERE j."secrets_v2Id" = s.id), '{}'),
		(SELECT m."rotationId" FROM secret_rotation_v2_secret_mappings m WHERE m."secretId" = s.id LIMIT 1)
		FROM secrets_v2 s WHERE s."folderId" = ANY(@ids) AND s.type = 'shared' ORDER BY s.key ASC`,
		pgx.NamedArgs{"ids": folderIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secrets").WithErrf("importSecrets.SharedSecrets: %w", err)
	}
	defer rows.Close()
	var out []importsservice.SharedSecret
	for rows.Next() {
		var sec importsservice.SharedSecret
		if err := rows.Scan(&sec.ID, &sec.FolderID, &sec.Version, &sec.Type, &sec.Key, &sec.EncryptedValue, &sec.EncryptedComment,
			&sec.SkipMultilineEncoding, &sec.CreatedAt, &sec.UpdatedAt, &sec.TagSlugs, &sec.RotationID); err != nil {
			return nil, errutil.DatabaseErr("Failed to find secrets").WithErrf("importSecrets.SharedSecrets: %w", err)
		}
		out = append(out, sec)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to find secrets").WithErrf("importSecrets.SharedSecrets: %w", err)
	}
	return out, nil
}

type importCiphers struct{ w *Wiring }

func (c importCiphers) ProjectDecrypter(ctx context.Context, projectID string) (importsservice.Decrypter, error) {
	return Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
}

// TODO(port): organization, project-folder-grants — replace with their services once they expose these reads.
type importCrossProject struct {
	db pg.DB
	w  *Wiring
}

func (c importCrossProject) PlanAllowsSharing(ctx context.Context, orgID uuid.UUID) (bool, error) {
	return Resolve[*licenseservice.Service](c.w, licenseServiceName).GetPlan(ctx, orgID.String()).Has(licensemodels.FeatureCrossProjectSecretSharing), nil
}

func (c importCrossProject) ProjectOrgID(ctx context.Context, projectID string) (*uuid.UUID, error) {
	var orgID uuid.UUID
	err := c.db.Replica().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).Scan(&orgID)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project").WithErrf("importCrossProject.ProjectOrgID: %w", err)
	}
	return &orgID, nil
}

func (c importCrossProject) SharingAllowed(ctx context.Context, orgID uuid.UUID) (bool, error) {
	var allowed bool
	err := c.db.Replica().QueryRow(ctx, `SELECT "allowCrossProjectSecretSharing" FROM organizations WHERE id = @id`,
		pgx.NamedArgs{"id": orgID}).Scan(&allowed)
	if err == pgx.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find organization").WithErrf("importCrossProject.SharingAllowed: %w", err)
	}
	return allowed, nil
}

func (c importCrossProject) GrantedFolders(ctx context.Context, targetProjectID string, folderIDs []uuid.UUID) (map[uuid.UUID]bool, error) {
	out := map[uuid.UUID]bool{}
	if len(folderIDs) == 0 {
		return out, nil
	}
	rows, err := c.db.Replica().Query(ctx, `SELECT "sourceFolderId" FROM project_folder_grants
		WHERE "sourceFolderId" = ANY(@ids) AND "targetProjectId" = @target`,
		pgx.NamedArgs{"ids": folderIDs, "target": targetProjectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder grants").WithErrf("importCrossProject.GrantedFolders: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder grants").WithErrf("importCrossProject.GrantedFolders: %w", err)
	}
	for _, id := range ids {
		out[id] = true
	}
	return out, nil
}

// importReadLimits applies what secretReadSlot and secretsOrgBudget do around a read: check the budget,
// take a slot sized by the key, and charge the secrets returned once the read succeeds.
type importReadLimits struct{ w *Wiring }

func (l importReadLimits) Load(ctx context.Context, sizeKey string, load func(reportSize func(int) error) (int, error)) error {
	limits := Resolve[*SecretReadLimits](l.w, SecretReadLimitsName)
	caller := limits.Caller(ctx)
	writer := route.ResponseWriter(ctx)
	if err := limits.OrgBudget.Check(ctx, caller, writer); err != nil {
		return err
	}
	read, err := limits.Concurrency.Acquire(caller, writer, sizeKey)
	if err != nil {
		return err
	}
	returned, err := load(read.ReportSize)
	read.Release()
	if err != nil {
		return err
	}
	limits.OrgBudget.Charge(ctx, caller, returned)
	return nil
}
