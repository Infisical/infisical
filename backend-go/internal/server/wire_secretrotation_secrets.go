package server

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	eventsmodels "github.com/infisical/api/internal/domain/platform/events/models"
	eventsservice "github.com/infisical/api/internal/domain/platform/events/service"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	reminderservice "github.com/infisical/api/internal/domain/platform/reminder/service"
	reminderstore "github.com/infisical/api/internal/domain/platform/reminder/store"
	rotationmodels "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	rotationservice "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

// rotationSecrets writes a rotation's mapped secrets straight to the secrets tables, as the TS
// fnSecretBulkInsert, fnSecretBulkUpdate and fnSecretBulkDelete do: the secret rows, one version per
// write, a folder commit of the shared changes, and a secret-modified event per shared secret.
// TODO(port): secrets-crud — call the secrets service's bulk writes once they are on the base branch.
// TODO(port): secret-folders-imports — folder checkpoints after a commit (createFolderCheckpoint).
type rotationSecrets struct {
	w         *Wiring
	db        pg.DB
	conns     pgtx.Runner[pgtx.Conn]
	cache     secretCache
	events    rotationSecretEvents
	reminders rotationSecretReminders
	queue     *queue.Service
}

type rotationSecretEvents interface {
	EmitIn(ctx context.Context, tx *pgtx.Tx, events []eventsmodels.Input) error
}

type rotationSecretReminders interface {
	DeleteBySecret(ctx context.Context, st reminderstore.Store, tx *pgtx.Tx, secretID string) error
}

func newRotationSecrets(w *Wiring) rotationSecrets {
	return rotationSecrets{
		w:         w,
		db:        w.Infra.DB,
		conns:     pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) pgtx.Conn { return c }),
		cache:     secretCache{db: w.Infra.DB, keyStore: w.Infra.KeyStore},
		events:    lazyRotationSecretEvents{w},
		reminders: lazyRotationSecretReminders{w},
		queue:     w.Infra.Queue,
	}
}

// The events and reminder services are built after this domain, so they are resolved on use.
type lazyRotationSecretEvents struct{ w *Wiring }

func (l lazyRotationSecretEvents) EmitIn(ctx context.Context, tx *pgtx.Tx, events []eventsmodels.Input) error {
	return Resolve[*eventsservice.Service](l.w, ProvidedEvents).EmitIn(ctx, tx, events)
}

type lazyRotationSecretReminders struct{ w *Wiring }

func (l lazyRotationSecretReminders) DeleteBySecret(ctx context.Context, st reminderstore.Store, tx *pgtx.Tx, secretID string) error {
	return Resolve[*reminderservice.Service](l.w, reminderServiceName).DeleteBySecret(ctx, st, tx, secretID)
}

var rotationSecretModified = eventsmodels.MustDefine("secrets", "secret", "modified", 1)

type rotationSecretPrevious struct {
	Environment string `json:"environment,omitempty"`
	SecretPath  string `json:"secretPath,omitempty"`
}

type rotationSecretModifiedData struct {
	SecretID         string                  `json:"secretId"`
	ProjectID        string                  `json:"projectId"`
	Environment      string                  `json:"environment"`
	SecretPath       string                  `json:"secretPath"`
	ModificationType string                  `json:"modificationType"`
	Previous         *rotationSecretPrevious `json:"previous,omitempty"`
}

const (
	commitChangeAdd    = "add"
	commitChangeDelete = "delete"
)

type commitChange struct {
	changeType      string
	secretVersionID uuid.UUID
	isUpdate        bool
}

func rotationSecretsErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to write the secrets of the secret rotation").WithErrf("rotationSecrets.%s: %w", op, err)
}

func (s rotationSecrets) within(ctx context.Context, tx *pgtx.Tx, work func(ctx context.Context, conn pgtx.Conn, tx *pgtx.Tx) error) error {
	return s.conns.Within(tx).Run(ctx, work)
}

func (s rotationSecrets) Seal(ctx context.Context, projectID string, orgID uuid.UUID, values []rotationservice.SecretValue) ([]rotationservice.SealedSecret, error) {
	keys := Resolve[*kmsservice.DataKeys](s.w, KmsCoreDataKeys)
	orgCipher, err := keys.OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}
	projectCipher, err := keys.ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	sealed := make([]rotationservice.SealedSecret, 0, len(values))
	for _, v := range values {
		encrypted, err := projectCipher.Encrypt([]byte(v.Value))
		if err != nil {
			return nil, err
		}
		index, err := projectCipher.SecretBlindIndex([]byte(v.Value))
		if err != nil {
			return nil, err
		}
		orgIndex, err := orgCipher.SecretBlindIndex([]byte(v.Value))
		if err != nil {
			return nil, err
		}
		sealed = append(sealed, rotationservice.SealedSecret{Key: v.Key, EncryptedValue: encrypted, BlindIndex: index, OrgBlindIndex: orgIndex})
	}
	return sealed, nil
}

func (s rotationSecrets) ConflictingKeys(ctx context.Context, tx *pgtx.Tx, folderID uuid.UUID, keys []string) ([]string, error) {
	var existing []string
	find := func(ctx context.Context, q pg.Querier) error {
		rows, err := q.Query(ctx, `SELECT key FROM secrets_v2 WHERE "folderId" = @folderId AND key = ANY(@keys) AND type = 'shared'`,
			pgx.NamedArgs{"folderId": folderID, "keys": keys})
		if err != nil {
			return rotationSecretsErr("ConflictingKeys", err)
		}
		found, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return rotationSecretsErr("ConflictingKeys", err)
		}
		for _, key := range keys {
			if slices.Contains(found, key) {
				existing = append(existing, key)
			}
		}
		return nil
	}
	if tx == nil {
		return existing, find(ctx, s.db.Primary())
	}
	return existing, s.within(ctx, tx, func(ctx context.Context, conn pgtx.Conn, _ *pgtx.Tx) error {
		return find(ctx, conn.Writer())
	})
}

func (s rotationSecrets) Insert(ctx context.Context, tx *pgtx.Tx, in rotationservice.SecretsWrite) ([]uuid.UUID, error) {
	var ids []uuid.UUID
	err := s.within(ctx, tx, func(ctx context.Context, conn pgtx.Conn, tx *pgtx.Tx) error {
		q := conn.Writer()
		changes := make([]commitChange, 0, len(in.Values))
		for _, v := range in.Values {
			var id uuid.UUID
			err := q.QueryRow(ctx, `
				INSERT INTO secrets_v2 (key, "encryptedValue", "folderId", "secretValueBlindIndex", "secretValueOrgBlindIndex")
				VALUES (@key, @value, @folderId, @index, @orgIndex) RETURNING id`,
				pgx.NamedArgs{"key": v.Key, "value": v.EncryptedValue, "folderId": in.Location.FolderID, "index": v.BlindIndex, "orgIndex": v.OrgBlindIndex}).Scan(&id)
			if err != nil {
				return rotationSecretsErr("Insert", err)
			}
			versionID, err := insertSecretVersion(ctx, q, id, in.Actor)
			if err != nil {
				return err
			}
			ids = append(ids, id)
			changes = append(changes, commitChange{changeType: commitChangeAdd, secretVersionID: versionID})
		}
		if err := s.commit(ctx, q, in.Actor, in.Location.FolderID, "Secret Created", changes); err != nil {
			return err
		}
		return s.emit(ctx, tx, in.Location, "created", ids, nil)
	})
	return ids, err
}

func (s rotationSecrets) UpdateValues(ctx context.Context, tx *pgtx.Tx, in rotationservice.SecretsWrite) error {
	return s.within(ctx, tx, func(ctx context.Context, conn pgtx.Conn, tx *pgtx.Tx) error {
		q := conn.Writer()
		ids := make([]uuid.UUID, 0, len(in.Values))
		for _, v := range in.Values {
			id, err := updateSharedSecret(ctx, q, in.Location.FolderID, v.Key,
				`"encryptedValue" = @value, "secretValueBlindIndex" = @index, "secretValueOrgBlindIndex" = @orgIndex`,
				pgx.NamedArgs{"value": v.EncryptedValue, "index": v.BlindIndex, "orgIndex": v.OrgBlindIndex})
			if err != nil {
				return err
			}
			ids = append(ids, id)
		}
		return s.afterUpdate(ctx, q, tx, in.Actor, in.Location, ids)
	})
}

func (s rotationSecrets) Rename(ctx context.Context, tx *pgtx.Tx, in rotationservice.SecretsRename) error {
	return s.within(ctx, tx, func(ctx context.Context, conn pgtx.Conn, tx *pgtx.Tx) error {
		q := conn.Writer()
		current := make([]string, 0, len(in.NewKeys))
		for key := range in.NewKeys {
			current = append(current, key)
		}
		slices.Sort(current)
		ids := make([]uuid.UUID, 0, len(current))
		for _, key := range current {
			id, err := updateSharedSecret(ctx, q, in.Location.FolderID, key, `key = @newKey`, pgx.NamedArgs{"newKey": in.NewKeys[key]})
			if err != nil {
				return err
			}
			ids = append(ids, id)
		}
		return s.afterUpdate(ctx, q, tx, in.Actor, in.Location, ids)
	})
}

// updateSharedSecret is secretDAL.bulkUpdate for one shared secret: the update bumps the version,
// and a secret that is gone fails the write.
func updateSharedSecret(ctx context.Context, q pg.Querier, folderID uuid.UUID, key, set string, args pgx.NamedArgs) (uuid.UUID, error) {
	args["folderId"], args["key"] = folderID, key
	var id uuid.UUID
	err := q.QueryRow(ctx, `UPDATE secrets_v2 SET `+set+`, version = version + 1, "updatedAt" = now()
		WHERE "folderId" = @folderId AND key = @key AND type = 'shared' RETURNING id`, args).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, errutil.BadRequest("Failed to update document")
	}
	if err != nil {
		return uuid.Nil, rotationSecretsErr("updateSharedSecret", err)
	}
	return id, nil
}

// afterUpdate records a version per updated secret, drops the secrets' stored references (the
// values a rotation writes reference nothing), and commits the versions that changed something.
func (s rotationSecrets) afterUpdate(ctx context.Context, q pg.Querier, tx *pgtx.Tx, actor *auth.Identity, loc rotationmodels.Location, ids []uuid.UUID) error {
	changes := make([]commitChange, 0, len(ids))
	for _, id := range ids {
		versionID, err := insertSecretVersion(ctx, q, id, actor)
		if err != nil {
			return err
		}
		unchanged, err := versionMatchesPrevious(ctx, q, versionID)
		if err != nil {
			return err
		}
		if !unchanged {
			changes = append(changes, commitChange{changeType: commitChangeAdd, secretVersionID: versionID, isUpdate: true})
		}
	}
	if _, err := q.Exec(ctx, `DELETE FROM secret_references_v2 WHERE "secretId" = ANY(@ids)`, pgx.NamedArgs{"ids": ids}); err != nil {
		return rotationSecretsErr("afterUpdate", err)
	}
	if err := s.commit(ctx, q, actor, loc.FolderID, "Secret Updated", changes); err != nil {
		return err
	}
	return s.emit(ctx, tx, loc, "updated", ids, nil)
}

// versionMatchesPrevious ports compareSecretVersions (filterIgnoredChanges): a version equal to the
// one before it is left out of the folder commit. Values are compared by blind index, or by their
// ciphertext when either version predates blind indexes.
func versionMatchesPrevious(ctx context.Context, q pg.Querier, versionID uuid.UUID) (bool, error) {
	var same bool
	err := q.QueryRow(ctx, `
		SELECT COALESCE((
			SELECT p.key = v.key
				AND (p."secretValueBlindIndex" = v."secretValueBlindIndex" OR p."encryptedValue" IS NOT DISTINCT FROM v."encryptedValue")
				AND p."encryptedComment" IS NOT DISTINCT FROM v."encryptedComment"
				AND p."skipMultilineEncoding" IS NOT DISTINCT FROM v."skipMultilineEncoding"
				AND (p.metadata IS NULL OR jsonb_typeof(p.metadata) <> 'array' OR jsonb_array_length(p.metadata) = 0)
				AND NOT EXISTS (SELECT 1 FROM secret_version_v2_tag_junction j WHERE j."secret_versions_v2Id" = p.id)
			FROM secret_versions_v2 p
			WHERE p."secretId" = v."secretId" AND p.version < v.version
			ORDER BY p.version DESC LIMIT 1), false)
		FROM secret_versions_v2 v WHERE v.id = @id`, pgx.NamedArgs{"id": versionID}).Scan(&same)
	if err != nil {
		return false, rotationSecretsErr("versionMatchesPrevious", err)
	}
	return same, nil
}

func insertSecretVersion(ctx context.Context, q pg.Querier, secretID uuid.UUID, actor *auth.Identity) (uuid.UUID, error) {
	args := pgx.NamedArgs{"id": secretID, "actorType": string(auth.ActorTypePlatform), "userActorId": nil, "identityActorId": nil}
	if actor != nil {
		args["actorType"] = string(actor.Actor)
		switch actor.Actor {
		case auth.ActorTypeUser:
			args["userActorId"] = actor.ActorID
		case auth.ActorTypeIdentity:
			args["identityActorId"] = actor.ActorID
		}
	}
	var versionID uuid.UUID
	err := q.QueryRow(ctx, `
		INSERT INTO secret_versions_v2 (version, type, key, "encryptedValue", "encryptedComment", "skipMultilineEncoding",
			"secretId", "folderId", "userId", "actorType", "userActorId", "identityActorId",
			"secretValueBlindIndex", "secretValueOrgBlindIndex")
		SELECT s.version, s.type, s.key, s."encryptedValue", s."encryptedComment", s."skipMultilineEncoding",
			s.id, s."folderId", s."userId", @actorType, @userActorId, @identityActorId,
			s."secretValueBlindIndex", s."secretValueOrgBlindIndex"
		FROM secrets_v2 s WHERE s.id = @id
		RETURNING id`, args).Scan(&versionID)
	if err != nil {
		return uuid.Nil, rotationSecretsErr("insertSecretVersion", err)
	}
	return versionID, nil
}

// commit ports folderCommitService.createCommit without the checkpoint it may take afterwards.
func (s rotationSecrets) commit(ctx context.Context, q pg.Querier, actor *auth.Identity, folderID uuid.UUID, message string, changes []commitChange) error {
	if len(changes) == 0 {
		return nil
	}
	actorType := string(auth.ActorTypePlatform)
	metadata := map[string]string{}
	if actor != nil {
		actorType = string(actor.Actor)
		metadata["id"] = actor.ActorID.String()
		var name *string
		var err error
		switch actor.Actor {
		case auth.ActorTypeUser:
			err = q.QueryRow(ctx, `SELECT username FROM users WHERE id = @id`, pgx.NamedArgs{"id": actor.ActorID}).Scan(&name)
		case auth.ActorTypeIdentity:
			err = q.QueryRow(ctx, `SELECT name FROM identities WHERE id = @id`, pgx.NamedArgs{"id": actor.ActorID}).Scan(&name)
		}
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return rotationSecretsErr("commit", err)
		}
		if name != nil {
			metadata["name"] = *name
		}
	}
	var commitID uuid.UUID
	err := q.QueryRow(ctx, `
		INSERT INTO folder_commits ("actorMetadata", "actorType", message, "folderId", "envId")
		SELECT @metadata, @actorType, @message, f.id, f."envId" FROM secret_folders f WHERE f.id = @folderId
		RETURNING id`,
		pgx.NamedArgs{"metadata": metadata, "actorType": actorType, "message": message, "folderId": folderID}).Scan(&commitID)
	if errors.Is(err, pgx.ErrNoRows) {
		return errutil.NotFound("Folder with ID %s not found", folderID)
	}
	if err != nil {
		return rotationSecretsErr("commit", err)
	}
	for _, change := range changes {
		_, err := q.Exec(ctx, `
			INSERT INTO folder_commit_changes ("folderCommitId", "changeType", "secretVersionId", "isUpdate")
			VALUES (@commitId, @changeType, @versionId, @isUpdate)`,
			pgx.NamedArgs{"commitId": commitID, "changeType": change.changeType, "versionId": change.secretVersionID, "isUpdate": change.isUpdate})
		if err != nil {
			return rotationSecretsErr("commit", err)
		}
	}
	return nil
}

func (s rotationSecrets) emit(ctx context.Context, tx *pgtx.Tx, loc rotationmodels.Location, modification string, ids []uuid.UUID, previous *rotationSecretPrevious) error {
	if len(ids) == 0 {
		return nil
	}
	inputs := make([]eventsmodels.Input, 0, len(ids))
	for _, id := range ids {
		inputs = append(inputs, rotationSecretModified.Build(rotationSecretModifiedData{
			SecretID: id.String(), ProjectID: loc.ProjectID, Environment: loc.EnvSlug, SecretPath: loc.FolderPath,
			ModificationType: modification, Previous: previous,
		}))
	}
	return s.events.EmitIn(ctx, tx, inputs)
}

type deletedSecret struct {
	id     uuid.UUID
	shared bool
}

// deleteKeys is secretDAL.deleteMany for shared secrets: deleting a shared secret deletes every
// personal override of its key too.
func deleteKeys(ctx context.Context, q pg.Querier, folderID uuid.UUID, keys []string) ([]deletedSecret, error) {
	rows, err := q.Query(ctx, `
		DELETE FROM secrets_v2 WHERE "folderId" = @folderId AND key = ANY(@keys) AND type IN ('shared', 'personal')
		RETURNING id, type = 'shared'`, pgx.NamedArgs{"folderId": folderID, "keys": keys})
	if err != nil {
		return nil, rotationSecretsErr("deleteKeys", err)
	}
	deleted, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (deletedSecret, error) {
		var d deletedSecret
		err := row.Scan(&d.id, &d.shared)
		return d, err
	})
	if err != nil {
		return nil, rotationSecretsErr("deleteKeys", err)
	}
	return deleted, nil
}

func sharedIDs(deleted []deletedSecret) []uuid.UUID {
	var ids []uuid.UUID
	for _, d := range deleted {
		if d.shared {
			ids = append(ids, d.id)
		}
	}
	return ids
}

func (s rotationSecrets) DeleteShared(ctx context.Context, tx *pgtx.Tx, loc rotationmodels.Location, keys []string) error {
	return s.within(ctx, tx, func(ctx context.Context, conn pgtx.Conn, tx *pgtx.Tx) error {
		q := conn.Writer()
		deleted, err := deleteKeys(ctx, q, loc.FolderID, keys)
		if err != nil {
			return err
		}
		shared := sharedIDs(deleted)
		for _, id := range shared {
			if err := s.reminders.DeleteBySecret(ctx, reminderstore.NewPostgres(conn), tx, id.String()); err != nil {
				return err
			}
		}
		rows, err := q.Query(ctx, `
			SELECT DISTINCT ON ("secretId") id FROM secret_versions_v2
			WHERE "folderId" = @folderId AND "secretId" = ANY(@ids) ORDER BY "secretId", version DESC`,
			pgx.NamedArgs{"folderId": loc.FolderID, "ids": shared})
		if err != nil {
			return rotationSecretsErr("DeleteShared", err)
		}
		versionIDs, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
		if err != nil {
			return rotationSecretsErr("DeleteShared", err)
		}
		changes := make([]commitChange, 0, len(versionIDs))
		for _, versionID := range versionIDs {
			changes = append(changes, commitChange{changeType: commitChangeDelete, secretVersionID: versionID})
		}
		// Rotated secrets are shared, so the actor is recorded by type only, as the TS delete does.
		if err := s.commit(ctx, q, nil, loc.FolderID, "Secret Deleted", changes); err != nil {
			return err
		}
		return s.emit(ctx, tx, loc, "deleted", shared, nil)
	})
}

func (s rotationSecrets) ReferencedKeys(ctx context.Context, loc rotationmodels.Location, keys []string) ([]string, error) {
	rows, err := s.db.Primary().Query(ctx, `
		SELECT DISTINCT r."secretKey" FROM secret_references_v2 r
		JOIN secrets_v2 s ON s.id = r."secretId"
		JOIN secret_folders f ON f.id = s."folderId"
		JOIN project_environments e ON e.id = f."envId"
		WHERE r.environment = @env AND r."secretPath" = @path AND r."secretKey" = ANY(@keys)
			AND ((r."targetProjectSlug" IS NULL AND e."projectId" = @projectId)
				OR r."targetProjectSlug" = (SELECT slug FROM projects WHERE id = @projectId))`,
		pgx.NamedArgs{"env": loc.EnvSlug, "path": loc.FolderPath, "keys": keys, "projectId": loc.ProjectID})
	if err != nil {
		return nil, rotationSecretsErr("ReferencedKeys", err)
	}
	referenced, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, rotationSecretsErr("ReferencedKeys", err)
	}
	type folderSecret struct {
		key    string
		shared bool
		value  []byte
	}
	rows, err = s.db.Primary().Query(ctx, `
		SELECT key, type = 'shared', "encryptedValue" FROM secrets_v2 WHERE "folderId" = @folderId AND "encryptedValue" IS NOT NULL`,
		pgx.NamedArgs{"folderId": loc.FolderID})
	if err != nil {
		return nil, rotationSecretsErr("ReferencedKeys", err)
	}
	secrets, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (folderSecret, error) {
		var fs folderSecret
		err := row.Scan(&fs.key, &fs.shared, &fs.value)
		return fs, err
	})
	if err != nil {
		return nil, rotationSecretsErr("ReferencedKeys", err)
	}
	if len(secrets) > 0 {
		cipher, err := Resolve[*kmsservice.DataKeys](s.w, KmsCoreDataKeys).ProjectCipher(ctx, loc.ProjectID)
		if err != nil {
			return nil, err
		}
		for _, secret := range secrets {
			plain, err := cipher.Decrypt(secret.value)
			if err != nil {
				return nil, err
			}
			for _, key := range keys {
				isMovedSecret := secret.shared && secret.key == key
				if !isMovedSecret && strings.Contains(string(plain), "${"+key+"}") && !slices.Contains(referenced, key) {
					referenced = append(referenced, key)
				}
			}
		}
	}
	return referenced, nil
}

func (s rotationSecrets) Move(ctx context.Context, tx *pgtx.Tx, in rotationservice.SecretsMove) error {
	return s.within(ctx, tx, func(ctx context.Context, conn pgtx.Conn, tx *pgtx.Tx) error {
		q := conn.Writer()
		if len(in.OverwriteKeys) > 0 {
			overwritten, err := deleteKeys(ctx, q, in.To.FolderID, in.OverwriteKeys)
			if err != nil {
				return err
			}
			if err := s.emit(ctx, tx, in.To, "deleted", sharedIDs(overwritten), nil); err != nil {
				return err
			}
		}
		rows, err := q.Query(ctx, `
			UPDATE secrets_v2 SET "folderId" = @to WHERE "folderId" = @from AND key = ANY(@keys) AND type = 'shared' RETURNING id`,
			pgx.NamedArgs{"to": in.To.FolderID, "from": in.From.FolderID, "keys": in.Keys})
		if err != nil {
			return rotationSecretsErr("Move", err)
		}
		moved, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
		if err != nil {
			return rotationSecretsErr("Move", err)
		}
		if len(moved) == 0 {
			return nil
		}
		if _, err := q.Exec(ctx, `UPDATE secret_versions_v2 SET "folderId" = @to WHERE "secretId" = ANY(@ids)`,
			pgx.NamedArgs{"to": in.To.FolderID, "ids": moved}); err != nil {
			return rotationSecretsErr("Move", err)
		}
		return s.emit(ctx, tx, in.To, "updated", moved, previousLocation(in.From, in.To))
	})
}

// previousLocation is what changed between two locations, nil when nothing did.
func previousLocation(from, to rotationmodels.Location) *rotationSecretPrevious {
	previous := &rotationSecretPrevious{}
	if from.EnvSlug != to.EnvSlug {
		previous.Environment = from.EnvSlug
	}
	if from.FolderPath != to.FolderPath {
		previous.SecretPath = from.FolderPath
	}
	if *previous == (rotationSecretPrevious{}) {
		return nil
	}
	return previous
}

const secretSyncDebounce = 3 * time.Second

type rotationSecretSyncJob struct {
	OrgID                  string          `json:"orgId"`
	SecretPath             string          `json:"secretPath"`
	ProjectID              string          `json:"projectId"`
	EnvironmentSlug        string          `json:"environmentSlug"`
	EnvironmentName        string          `json:"environmentName"`
	ExcludeReplication     bool            `json:"excludeReplication"`
	DeDupeQueue            map[string]bool `json:"_deDupeQueue"`
	DeDupeReplicationQueue map[string]bool `json:"_deDupeReplicationQueue"`
	Depth                  int             `json:"_depth"`
}

// AfterChange invalidates the project's secret cache and queues secretQueueService.syncSecrets
// for the folder, without replication, as every rotation write does.
func (s rotationSecrets) AfterChange(ctx context.Context, orgID uuid.UUID, loc rotationmodels.Location) error {
	if err := s.cache.InvalidateProject(ctx, loc.ProjectID); err != nil {
		return err
	}
	if s.queue == nil {
		return nil
	}
	dedupe := "secret-queue-dedupe-" + loc.EnvSlug + "-" + loc.FolderPath
	jobID := fmt.Sprintf("secret-queue-sync_%s_%s_%s_%d", loc.ProjectID, loc.EnvSlug, loc.FolderPath,
		time.Now().UnixMilli()/secretSyncDebounce.Milliseconds())
	// JS String.replace swaps only the first match of each.
	jobID = strings.Replace(strings.Replace(jobID, "/", "-", 1), ":", "-", 1)
	return s.queue.Enqueue(ctx, queue.QueueSecretSync, queue.JobSecretSync, rotationSecretSyncJob{
		OrgID: orgID.String(), SecretPath: loc.FolderPath, ProjectID: loc.ProjectID, EnvironmentSlug: loc.EnvSlug,
		EnvironmentName: loc.EnvName, ExcludeReplication: true,
		DeDupeQueue: map[string]bool{dedupe: true}, DeDupeReplicationQueue: map[string]bool{dedupe: true},
	}, queue.JobOptions{
		JobID: jobID, Delay: secretSyncDebounce, Attempts: 5,
		Backoff: &queue.Backoff{Type: queue.BackoffExponential, Delay: secretSyncDebounce},
	})
}
