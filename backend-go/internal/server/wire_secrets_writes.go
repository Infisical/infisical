package server

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	projecteventsmodels "github.com/infisical/api/internal/domain/platform/projectevents/models"
	projecteventsservice "github.com/infisical/api/internal/domain/platform/projectevents/service"
	remindermodels "github.com/infisical/api/internal/domain/platform/reminder/models"
	reminderservice "github.com/infisical/api/internal/domain/platform/reminder/service"
	secretsservice "github.com/infisical/api/internal/domain/secretsmanager/secrets/service"
	secretsstore "github.com/infisical/api/internal/domain/secretsmanager/secrets/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/picomatch"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/api/internal/services/secretmanager/secretfolder"
)

func secretWriteDeps(w *Wiring) *secretsservice.WriteDeps {
	db := w.Infra.DB
	return &secretsservice.WriteDeps{
		Tx:          rotatedSecretGuard{pgtx.NewRunner(db, func(c pgtx.Conn) secretsstore.Store { return secretsstore.NewPostgres(c) })},
		HoneyTokens: secretHoneyTokens{db},
		Rotations:   secretRotations{db},
		Ciphers:     secretCiphers{w},
		Folders:     secretFolders{db: db, folders: w.Services.SecretManager.SecretFolder},
		Tags:        secretTags{db},
		Approvals:   secretApprovals{db},
		Effects:     secretWriteEffects{w},
	}
}

// rotatedSecretGuard maps the deferred rotation-mapping foreign key, which fails at COMMIT, to the TS message.
type rotatedSecretGuard struct {
	pgtx.Runner[secretsstore.Store]
}

func (g rotatedSecretGuard) Run(ctx context.Context, work func(ctx context.Context, st secretsstore.Store, tx *pgtx.Tx) error) error {
	err := g.Runner.Run(ctx, work)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23503" && pgErr.TableName == "secret_rotation_v2_secret_mappings" {
		return errutil.BadRequest("Cannot delete rotated secrets")
	}
	return err
}

// TODO(port): honey-tokens
type secretHoneyTokens struct{ db pg.DB }

func (h secretHoneyTokens) IsHoneyToken(ctx context.Context, secretID uuid.UUID) (bool, error) {
	var exists bool
	err := h.db.Replica().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM honey_token_secret_mappings WHERE "secretId" = $1)`, secretID).Scan(&exists)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to check honey token").WithErrf("secretHoneyTokens.IsHoneyToken: %w", err)
	}
	return exists, nil
}

// TODO(port): secret-rotations
type secretRotations struct{ db pg.DB }

func (r secretRotations) IsRotated(ctx context.Context, secretID uuid.UUID) (bool, error) {
	var exists bool
	err := r.db.Replica().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM secret_rotation_v2_secret_mappings WHERE "secretId" = $1)`, secretID).Scan(&exists)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to check secret rotation").WithErrf("secretRotations.IsRotated: %w", err)
	}
	return exists, nil
}

// secretCiphers resolves the KMS data keys on use: kmscore is built independently of this domain.
type secretCiphers struct{ w *Wiring }

func (c secretCiphers) ProjectCipher(ctx context.Context, projectID string) (secretsservice.Cipher, error) {
	return Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
}

func (c secretCiphers) OrganizationCipher(ctx context.Context, orgID uuid.UUID) (secretsservice.Cipher, error) {
	return Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).OrganizationCipher(ctx, orgID)
}

// TODO(port): secret-folders-imports
type secretFolders struct {
	db      pg.DB
	folders *secretfolder.Service
}

func (f secretFolders) FindFolder(ctx context.Context, projectID, environment, secretPath string) (*secretsservice.Folder, error) {
	folder := &secretsservice.Folder{Environment: environment}
	err := f.db.Replica().QueryRow(ctx, `SELECT id, name FROM project_environments WHERE "projectId" = $1 AND slug = $2`,
		projectID, environment).Scan(&folder.EnvID, &folder.EnvName)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find environment").WithErrf("secretFolders.FindFolder: %w", err)
	}
	lookup, err := f.folders.LoadFolders(ctx, projectID, []uuid.UUID{folder.EnvID})
	if err != nil {
		return nil, err
	}
	node, ok := lookup.GetByPath(folder.EnvID, secretPath)
	if !ok {
		return nil, nil
	}
	folder.ID = node.ID
	return folder, nil
}

// TODO(port): secret-tags
type secretTags struct{ db pg.DB }

func (t secretTags) ByID(ctx context.Context, projectID string, ids []uuid.UUID) ([]secretsservice.Tag, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := t.db.Replica().Query(ctx, `SELECT id, slug, color FROM secret_tags WHERE "projectId" = $1 AND id = ANY($2)`, projectID, ids)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find tags").WithErrf("secretTags.ByID: %w", err)
	}
	tags, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (secretsservice.Tag, error) {
		var tag secretsservice.Tag
		err := row.Scan(&tag.ID, &tag.Slug, &tag.Color)
		return tag, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find tags").WithErrf("secretTags.ByID: %w", err)
	}
	return tags, nil
}

// secretApprovals ports getSecretApprovalPolicy + shouldApplyPolicy over the global approval tables.
// TODO(port): secret-approvals-sharing
type secretApprovals struct{ db pg.DB }

func (a secretApprovals) PolicyApplies(ctx context.Context, actor *auth.Identity, projectID, environment, secretPath string) (bool, error) {
	var envID uuid.UUID
	err := a.db.Replica().QueryRow(ctx, `SELECT id FROM project_environments WHERE "projectId" = $1 AND slug = $2`,
		projectID, environment).Scan(&envID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, errutil.NotFound("Environment with slug '%s' not found in project with ID %s", environment, projectID)
	}
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find environment").WithErrf("secretApprovals.PolicyApplies: %w", err)
	}
	rows, err := a.db.Replica().Query(ctx, `
		SELECT e."secretPath", COALESCE(p."bypassForMachineIdentities", false)
		FROM approval_policies p
		JOIN approval_policy_secret_environments e ON e."policyId" = p.id
		JOIN project_environments env ON env.id = e."envId" AND env."deleteAfter" IS NULL
		WHERE p.type = 'secret-change' AND e."envId" = $1`, envID)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find approval policies").WithErrf("secretApprovals.PolicyApplies: %w", err)
	}
	type policy struct {
		path   string
		bypass bool
	}
	policies, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (policy, error) {
		var p policy
		err := row.Scan(&p.path, &p.bypass)
		return p, err
	})
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find approval policies").WithErrf("secretApprovals.PolicyApplies: %w", err)
	}
	if actor.Actor != auth.ActorTypeUser && actor.Actor != auth.ActorTypeIdentity {
		return false, nil
	}
	for _, p := range policies {
		if p.path != "" && !picomatch.IsMatch(secretPath, p.path) && !picomatch.IsMatch(secretPath, "/"+strings.TrimPrefix(p.path, "/")) {
			continue
		}
		// Which policy governs decides the bypass flag; without the full ranking a matching policy that does not
		// exempt this actor is treated as governing, so the write answers 501 instead of skipping approval.
		if actor.Actor == auth.ActorTypeIdentity && p.bypass {
			continue
		}
		return true, nil
	}
	return false, nil
}

type secretWriteEffects struct{ w *Wiring }

type secretSyncJob struct {
	SecretPath             string          `json:"secretPath"`
	OrgID                  string          `json:"orgId"`
	ActorID                string          `json:"actorId"`
	Actor                  string          `json:"actor"`
	ProjectID              string          `json:"projectId"`
	EnvironmentSlug        string          `json:"environmentSlug"`
	EnvironmentName        string          `json:"environmentName"`
	DeDupeQueue            map[string]bool `json:"_deDupeQueue"`
	DeDupeReplicationQueue map[string]bool `json:"_deDupeReplicationQueue"`
	Depth                  int             `json:"_depth"`
}

const secretSyncDebounce = 3 * time.Second

// SecretsChanged ports the post-commit half of the bridge writes: secret cache invalidation, reminder, and syncSecrets.
func (e secretWriteEffects) SecretsChanged(ctx context.Context, actor *auth.Identity, c *secretsservice.Changed) error {
	if err := (secretCache{db: e.w.Infra.DB, keyStore: e.w.Infra.KeyStore}).InvalidateProject(ctx, c.ProjectID); err != nil {
		return err
	}
	if c.Reminder != nil {
		reminders := Resolve[*reminderservice.Service](e.w, reminderServiceName)
		days := c.Reminder.RepeatDays
		for _, rec := range c.Secrets {
			err := reminders.Create(ctx, actor, rec.ID.String(), reminderservice.Input{
				Schedule:   remindermodels.ScheduleInput{Message: c.Reminder.Note, RepeatDays: &days},
				Recipients: c.Reminder.Recipients,
			})
			if err != nil {
				return err
			}
		}
	}
	if !c.Shared {
		return nil
	}
	return e.syncSecrets(ctx, actor, c, projectEventFor(c.Kind))
}

func projectEventFor(kind secretsservice.ChangeKind) projecteventsmodels.Event {
	switch kind {
	case secretsservice.ChangeCreated:
		return projecteventsmodels.SecretCreate
	case secretsservice.ChangeUpdated:
		return projecteventsmodels.SecretUpdate
	case secretsservice.ChangeDeleted:
		return projecteventsmodels.SecretDelete
	}
	panic(fmt.Sprintf("unknown secret change kind %q", kind))
}

func (e secretWriteEffects) syncSecrets(ctx context.Context, actor *auth.Identity, c *secretsservice.Changed, event projecteventsmodels.Event) error {
	subscribed, err := (projectEventPlans{e.w.Infra.License}).HasEventSubscriptions(ctx, actor.OrgID.String())
	if err != nil {
		return err
	}
	if subscribed {
		keys := make([]string, 0, len(c.Secrets))
		for _, rec := range c.Secrets {
			keys = append(keys, rec.Key)
		}
		err := Resolve[*projecteventsservice.Service](e.w, ProvidedProjectEvents).Publish(ctx, &projecteventsmodels.Payload{
			Type: event, ProjectID: c.ProjectID, SecretPath: c.SecretPath, Environment: c.Folder.Environment, SecretKeys: keys,
		})
		if err != nil {
			return err
		}
	}
	dedupe := fmt.Sprintf("secret-queue-dedupe-%s-%s", c.Folder.Environment, c.SecretPath)
	jobID := fmt.Sprintf("secret-queue-sync_%s_%s_%s_%d", c.ProjectID, c.Folder.Environment, c.SecretPath,
		time.Now().UnixMilli()/secretSyncDebounce.Milliseconds())
	return Resolve[queue.Queue](e.w, ProvidedQueue).Enqueue(ctx, queue.QueueSecretSync, queue.JobSecretSync, secretSyncJob{
		SecretPath: c.SecretPath, OrgID: actor.OrgID.String(), ActorID: actor.ActorID.String(), Actor: string(actor.Actor),
		ProjectID: c.ProjectID, EnvironmentSlug: c.Folder.Environment, EnvironmentName: c.Folder.EnvName,
		DeDupeQueue: map[string]bool{dedupe: true}, DeDupeReplicationQueue: map[string]bool{dedupe: true},
	}, queue.JobOptions{
		// JS String.replace swaps only the first slash.
		JobID: strings.Replace(jobID, "/", "-", 1), Delay: secretSyncDebounce, Attempts: 5,
	})
}
