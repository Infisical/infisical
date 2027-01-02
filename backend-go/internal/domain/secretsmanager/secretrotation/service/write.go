package service

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const rotationInProgressMessage = "A rotation is currently in progress for this secret rotation. Please try again shortly."

// CreateInput is a validated create request.
type CreateInput struct {
	Type                  models.Type
	Name                  string
	Description           *string
	ProjectID             string
	ConnectionID          uuid.UUID
	Environment           string
	SecretPath            string
	IsAutoRotationEnabled bool
	RotationInterval      int
	RotateAt              models.RotateAtUTC
	Parameters            json.RawMessage
	SecretsMapping        models.SecretsMapping
	TemporaryParameters   json.RawMessage
}

// Create issues the first credentials, then stores the rotation and its secrets.
func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*View, error) {
	if err := s.assertPlan(ctx, actor, "Failed to create secret rotation due to plan restriction. Upgrade plan to create secret rotations."); err != nil {
		return nil, err
	}
	if err := in.Type.AssertSupported(); err != nil {
		return nil, err
	}
	ability, err := s.ability(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	usesV2, err := s.deps.Projects.UsesSecretsV2(ctx, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if !usesV2 {
		return nil, errutil.BadRequest("Project version does not support Secret Rotation V2. Please upgrade your project via the Infiscal Dashboard to gain access.")
	}
	if err := ability.Assert(project.SecretRotationActionCreate.Name(), project.SubSecretRotation, map[string]any{
		"environment": in.Environment, "secretPath": in.SecretPath, "connectionId": in.ConnectionID.String(),
	}); err != nil {
		return nil, err
	}
	used, err := s.deps.Store.CountByProject(ctx, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Limits.AssertRotationsWithin(ctx, actor.OrgID, used, func(limitMax int) string {
		return "Project already has the maximum of " + itoa(limitMax) + " secret rotations. Delete secret rotations you no longer use before creating another."
	}); err != nil {
		return nil, err
	}
	folder, err := s.deps.Folders.FindByPath(ctx, in.ProjectID, in.Environment, in.SecretPath)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.BadRequest(`Could not find folder with path "%s" in environment "%s" for project with ID "%s"`, in.SecretPath, in.Environment, in.ProjectID)
	}
	connection, err := s.deps.Connections.ConnectForProject(ctx, actor, in.Type.ConnectionApps(), in.ConnectionID, in.ProjectID)
	if err != nil {
		return nil, err
	}
	conflict, err := s.deps.Store.FindByName(ctx, folder.FolderID, in.Name)
	if err != nil {
		return nil, err
	}
	if conflict != nil {
		return nil, models.NameTakenError(in.Name, in.SecretPath)
	}
	keys := in.SecretsMapping.SecretKeys()
	if err := s.assertNoConflictingSecrets(ctx, nil, folder.FolderID, in.SecretPath, keys); err != nil {
		return nil, err
	}

	target := &Target{
		Type: in.Type, ConnectionID: connection.ID, Parameters: in.Parameters, SecretsMapping: in.SecretsMapping,
		RotationInterval: in.RotationInterval, Location: *folder,
	}
	issued, err := s.deps.Providers.Issue(ctx, target, in.TemporaryParameters)
	if err != nil {
		return nil, asRotationError(err)
	}
	encrypted, err := s.encryptCredentials(ctx, in.ProjectID, []json.RawMessage{issued})
	if err != nil {
		return nil, err
	}
	values, err := s.deps.Providers.SecretsPayload(target, issued)
	if err != nil {
		return nil, asRotationError(err)
	}
	sealed, err := s.deps.Secrets.Seal(ctx, in.ProjectID, actor.OrgID, values)
	if err != nil {
		return nil, err
	}
	rotation, err := models.New(models.NewInput{
		Name: in.Name, Description: in.Description, Type: in.Type, Parameters: in.Parameters,
		SecretsMapping: in.SecretsMapping, EncryptedGeneratedCredentials: encrypted,
		IsAutoRotationEnabled: in.IsAutoRotationEnabled, RotationInterval: in.RotationInterval, RotateAt: in.RotateAt,
		Location: *folder, Connection: *connection, Now: s.now(),
	}, s.deps.Clock)
	if err != nil {
		return nil, err
	}
	var created *models.Rotation
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, rotations store.Store, tx *pgtx.Tx) error {
		if err := rotations.LockFolder(ctx, folder.FolderID); err != nil {
			return err
		}
		if err := s.assertNoConflictingSecrets(ctx, tx, folder.FolderID, in.SecretPath, keys); err != nil {
			return err
		}
		if created, err = rotations.Create(ctx, rotation); err != nil {
			return err
		}
		secretIDs, err := s.deps.Secrets.Insert(ctx, tx, SecretsWrite{Location: *folder, OrgID: connection.OrgID, Actor: actor, Values: sealed})
		if err != nil {
			return err
		}
		return rotations.AddSecretMappings(ctx, created.ID(), secretIDs)
	})
	if err != nil {
		return nil, asNameTaken(err, in.Name, in.SecretPath)
	}
	if err := s.deps.Secrets.AfterChange(ctx, connection.OrgID, *folder); err != nil {
		return nil, err
	}
	return s.view(ctx, created)
}

func (s *Service) assertNoConflictingSecrets(ctx context.Context, tx *pgtx.Tx, folderID uuid.UUID, secretPath string, keys []string) error {
	if err := models.AssertUniqueKeys(keys); err != nil {
		return err
	}
	existing, err := s.deps.Secrets.ConflictingKeys(ctx, tx, folderID, keys)
	if err != nil {
		return err
	}
	if len(existing) > 0 {
		return errutil.BadRequest(`The following secrets already exist at the path "%s": %s`, secretPath, strings.Join(existing, ", "))
	}
	return nil
}

// UpdateInput changes the settings of a rotation; nil fields stay as they are.
type UpdateInput struct {
	Type   models.Type
	ID     uuid.UUID
	Update models.Update
}

// Update edits a rotation, renames its secrets when the mapping changes, and rotates or queues a
// rotation when the new schedule asks for one.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, in UpdateInput) (*View, error) {
	if err := s.assertPlan(ctx, actor, "Failed to update secret rotation due to plan restriction. Upgrade plan to update secret rotations."); err != nil {
		return nil, err
	}
	r, err := s.deps.Store.FindByID(ctx, in.ID)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, errutil.NotFound("Could not find %s Rotation with ID %s", in.Type.Name(), in.ID)
	}
	if err := in.Type.AssertImmutableParameters(r.Parameters(), in.Update.Parameters); err != nil {
		return nil, err
	}
	ability, err := s.ability(ctx, actor, r.ProjectID())
	if err != nil {
		return nil, err
	}
	fields := subjectFields(r)
	if err := ability.Assert(project.SecretRotationActionEdit.Name(), project.SubSecretRotation, fields); err != nil {
		return nil, err
	}
	u := in.Update
	rotateNow := r.Type().RotatesOnIntervalChange() && u.RotationInterval != nil && *u.RotationInterval != r.Record().RotationInterval
	if rotateNow {
		if err := ability.Assert(project.SecretRotationActionRotateSecrets.Name(), project.SubSecretRotation, fields); err != nil {
			return nil, err
		}
	}
	if err := r.AssertType(in.Type); err != nil {
		return nil, err
	}
	if err := r.Type().AssertSupported(); err != nil {
		return nil, err
	}
	if err := s.assertNotRotating(ctx, r.ID(), rotationInProgressMessage); err != nil {
		return nil, err
	}

	loc, orgID := r.Location(), r.Connection().OrgID
	current := r.SecretsMapping()
	renames := map[string]string{}
	if u.SecretsMapping != nil && !u.SecretsMapping.Equal(current) {
		if err := models.AssertUniqueKeys(u.SecretsMapping.SecretKeys()); err != nil {
			return nil, err
		}
		for _, e := range current {
			if key, ok := u.SecretsMapping.Key(e.Field); ok {
				renames[e.SecretKey] = key
			}
		}
	}
	if err := r.Apply(u, s.deps.Clock, s.now()); err != nil {
		return nil, err
	}
	var updated *models.Rotation
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, rotations store.Store, tx *pgtx.Tx) error {
		if err := rotations.LockFolder(ctx, loc.FolderID); err != nil {
			return err
		}
		if len(renames) > 0 {
			var added []string
			for _, key := range u.SecretsMapping.SecretKeys() {
				if !contains(current.SecretKeys(), key) {
					added = append(added, key)
				}
			}
			if err := s.assertNoConflictingSecrets(ctx, tx, loc.FolderID, loc.FolderPath, added); err != nil {
				return err
			}
			if err := s.deps.Secrets.Rename(ctx, tx, SecretsRename{Location: loc, OrgID: orgID, Actor: actor, NewKeys: renames}); err != nil {
				return err
			}
		}
		updated, err = rotations.Save(ctx, r)
		return err
	})
	if err != nil {
		if u.Name != nil {
			return nil, asNameTaken(err, *u.Name, loc.FolderPath)
		}
		return nil, err
	}
	if len(renames) > 0 {
		if err := s.deps.Secrets.AfterChange(ctx, orgID, loc); err != nil {
			return nil, err
		}
	}
	s.deps.Audit.Record(ctx, actor, &auditlog.RecordInput{
		ProjectID: loc.ProjectID,
		Event:     auditlog.Event{Type: auditlog.EventTypeUpdateSecretRotation, Metadata: updateMetadata(in, updated)},
	})

	if rotateNow {
		var fresh *models.Rotation
		err := s.deps.Runner.Run(ctx, func(ctx context.Context, rotations store.Store, _ *pgtx.Tx) error {
			fresh, err = rotations.FindByID(ctx, in.ID)
			return err
		})
		if err == nil && fresh == nil {
			err = errutil.NotFound("Could not find secret rotation with ID %s", in.ID)
		}
		if err == nil {
			fresh, err = s.rotate(ctx, fresh, rotateOptions{actor: actor, manual: true, finalAttempt: true})
		}
		if err != nil {
			return nil, errutil.BadRequest("The rotation interval was updated, but rotating the credentials for the new interval failed: %s. Rotate the secrets to try again.", errorMessage(err))
		}
		return s.view(ctx, fresh)
	}
	if next := updated.NextRotationAt(); next != nil && next.Before(s.deps.Clock.NextCronRun(models.RotateAtUTC{})) {
		if err := s.deps.Queue.EnqueueRotation(ctx, RotationJob{RotationID: in.ID, QueuedAt: s.now(), IsManualRotation: true}, next); err != nil {
			return nil, err
		}
	}
	return s.view(ctx, updated)
}

func updateMetadata(in UpdateInput, r *models.Rotation) auditlog.UpdateSecretRotationEventMetadata {
	u := in.Update
	meta := auditlog.UpdateSecretRotationEventMetadata{
		Name: u.Name, IsAutoRotationEnabled: u.IsAutoRotationEnabled, Type: string(in.Type),
		RotationInterval: u.RotationInterval, RotationID: in.ID.String(), RotationName: r.Name(),
	}
	if u.Description != nil {
		meta.Description = *u.Description
	}
	if u.RotateAt != nil {
		meta.RotateAtUtc = &auditlog.UpdateSecretRotationEventMetadataRotateAtUtc{Hours: u.RotateAt.Hours, Minutes: u.RotateAt.Minutes}
	}
	if u.Parameters != nil {
		_ = json.Unmarshal(u.Parameters, &meta.Parameters)
	}
	if u.SecretsMapping != nil {
		_ = json.Unmarshal(u.SecretsMapping.JSON(), &meta.SecretsMapping)
	}
	return meta
}

// MoveInput moves a rotation and its secrets to another folder of the project.
type MoveInput struct {
	Type                   models.Type
	ID                     uuid.UUID
	DestinationEnvironment string
	DestinationSecretPath  string
	OverwriteDestination   bool
}

// MoveResult is the moved rotation and where it came from.
type MoveResult struct {
	Rotation          *View
	SourceEnvironment string
	SourceSecretPath  string
}

func (s *Service) Move(ctx context.Context, actor *auth.Identity, in MoveInput) (*MoveResult, error) {
	if err := s.assertPlan(ctx, actor, "Failed to move secret rotation due to plan restriction. Upgrade plan to manage secret rotations."); err != nil {
		return nil, err
	}
	r, err := s.deps.Store.FindByID(ctx, in.ID)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, notFoundByID(in.Type, in.ID)
	}
	if err := r.AssertType(in.Type); err != nil {
		return nil, err
	}
	if err := s.assertNotRotating(ctx, r.ID(), rotationInProgressMessage); err != nil {
		return nil, err
	}
	ability, err := s.ability(ctx, actor, r.ProjectID())
	if err != nil {
		return nil, err
	}
	if err := ability.Assert(project.SecretRotationActionDelete.Name(), project.SubSecretRotation, subjectFields(r)); err != nil {
		return nil, err
	}
	source := r.Location()
	dest, err := s.deps.Folders.FindByPath(ctx, source.ProjectID, in.DestinationEnvironment, in.DestinationSecretPath)
	if err != nil {
		return nil, err
	}
	if dest == nil {
		return nil, errutil.NotFound(`Destination folder with path "%s" in environment "%s" not found`, in.DestinationSecretPath, in.DestinationEnvironment)
	}
	if dest.FolderID == source.FolderID {
		return nil, errutil.BadRequest("Source and destination locations are the same")
	}
	if err := ability.Assert(project.SecretRotationActionCreate.Name(), project.SubSecretRotation, map[string]any{
		"environment": in.DestinationEnvironment, "secretPath": in.DestinationSecretPath, "connectionId": r.Connection().ID.String(),
	}); err != nil {
		return nil, err
	}
	keys := r.SecretsMapping().SecretKeys()
	orgID := r.Connection().OrgID
	// TODO(port): secrets-crud — rewrite the references to moved secrets (fnUpdateMovedSecretReferences).
	referenced, err := s.deps.Secrets.ReferencedKeys(ctx, source, keys)
	if err != nil {
		return nil, err
	}
	if len(referenced) > 0 {
		return nil, errutil.NotImplemented("Moving a secret rotation whose secrets other secrets reference is not supported in this version: %s", strings.Join(referenced, ", ")).WithShownMessage()
	}
	if err := r.MoveTo(*dest, s.now()); err != nil {
		return nil, err
	}
	var moved *models.Rotation
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, rotations store.Store, tx *pgtx.Tx) error {
		conflict, err := rotations.FindByName(ctx, dest.FolderID, r.Name())
		if err != nil {
			return err
		}
		if conflict != nil {
			return models.NameTakenError(r.Name(), in.DestinationSecretPath)
		}
		existing, err := s.deps.Secrets.ConflictingKeys(ctx, tx, dest.FolderID, keys)
		if err != nil {
			return err
		}
		if len(existing) > 0 && !in.OverwriteDestination {
			return errutil.BadRequest(`The following secrets already exist at the destination path "%s": %s. Set "overwriteDestination" to true to replace them.`, in.DestinationSecretPath, strings.Join(existing, ", "))
		}
		for _, key := range existing {
			if err := ability.Assert(project.SecretActionDelete.Name(), project.SubSecrets, map[string]any{
				"environment": in.DestinationEnvironment, "secretPath": in.DestinationSecretPath, "secretName": key,
			}); err != nil {
				return err
			}
		}
		if err := s.deps.Secrets.Move(ctx, tx, SecretsMove{From: source, To: *dest, OrgID: orgID, Actor: actor, Keys: keys, OverwriteKeys: existing}); err != nil {
			return err
		}
		moved, err = rotations.Save(ctx, r)
		return err
	})
	if err != nil {
		return nil, err
	}
	if err := s.deps.Secrets.AfterChange(ctx, orgID, *dest); err != nil {
		return nil, err
	}
	if err := s.deps.Secrets.AfterChange(ctx, orgID, source); err != nil {
		return nil, err
	}
	view, err := s.view(ctx, moved)
	if err != nil {
		return nil, err
	}
	return &MoveResult{Rotation: view, SourceEnvironment: source.EnvSlug, SourceSecretPath: source.FolderPath}, nil
}

// RotateSecrets rotates the credentials now, on the actor's request.
func (s *Service) RotateSecrets(ctx context.Context, actor *auth.Identity, rotationType models.Type, id uuid.UUID) (*View, error) {
	if err := s.assertPlan(ctx, actor, "Failed to rotate secret rotation secrets due to plan restriction. Upgrade plan to rotate secret rotation secrets."); err != nil {
		return nil, err
	}
	r, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, notFoundByID(rotationType, id)
	}
	if err := s.assertOn(ctx, actor, r, project.SecretRotationActionRotateSecrets.Name()); err != nil {
		return nil, err
	}
	if err := r.AssertType(rotationType); err != nil {
		return nil, err
	}
	if err := r.Type().AssertSupported(); err != nil {
		return nil, err
	}
	if err := s.assertNotRotating(ctx, id, "A rotation is already in progress. Please try again shortly."); err != nil {
		return nil, err
	}
	rotated, err := s.rotate(ctx, r, rotateOptions{actor: actor, manual: true, finalAttempt: true})
	if err != nil {
		var e *errutil.Error
		if errors.As(err, &e) && e.Message == errRotationInProgress.Message {
			return nil, err
		}
		return nil, errutil.InternalServer("%s", errorMessage(err)).WithShownMessage()
	}
	return s.view(ctx, rotated)
}

// CheckCredentials verifies the active credentials still work at the provider.
func (s *Service) CheckCredentials(ctx context.Context, actor *auth.Identity, rotationType models.Type, id uuid.UUID) error {
	if err := s.assertPlan(ctx, actor, "Failed to check secret rotation credentials due to plan restriction. Upgrade plan to check secret rotation credentials."); err != nil {
		return err
	}
	r, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return err
	}
	if r == nil {
		return notFoundByID(rotationType, id)
	}
	if err := s.assertOn(ctx, actor, r, project.SecretRotationActionReadGeneratedCreds.Name()); err != nil {
		return err
	}
	if err := r.AssertType(rotationType); err != nil {
		return err
	}
	if err := s.assertNotRotating(ctx, id, "A rotation is in progress. Please try again shortly."); err != nil {
		return err
	}
	creds, err := s.credentials(ctx, r)
	if err != nil {
		return err
	}
	if r.ActiveIndex() >= len(creds) {
		return errutil.BadRequest("No active credentials are available to check for this rotation.")
	}
	if !r.Type().IsSupported() {
		return errutil.BadRequest("Credential check is not yet supported for %s Rotations.", r.Type().Name())
	}
	checkErr := s.deps.Providers.Check(ctx, targetOf(r), creds[r.ActiveIndex()])
	var unsupported *errutil.Error
	if errors.As(checkErr, &unsupported) && errors.Is(checkErr, ErrCheckUnsupported) {
		return errutil.BadRequest("Credential check is not yet supported for %s Rotations.", r.Type().Name())
	}
	meta := auditlog.CheckSecretRotationCredentialsEventMetadata{
		Type: string(r.Type()), RotationID: id.String(), ConnectionID: r.Connection().ID.String(),
		FolderID: r.Location().FolderID.String(), Success: checkErr == nil,
	}
	if checkErr != nil {
		msg := checkErr.Error()
		meta.ErrorMessage = &msg
	}
	s.deps.Audit.Record(ctx, actor, &auditlog.RecordInput{
		ProjectID: r.ProjectID(),
		Event:     auditlog.Event{Type: auditlog.EventTypeSecretRotationCheckCredentials, Metadata: meta},
	})
	if checkErr != nil {
		msg := checkErr.Error()
		if msg == "" {
			msg = "Active credentials are no longer valid."
		}
		return errutil.BadRequest("%s", msg)
	}
	return nil
}

// ErrCheckUnsupported is returned by Providers.Check for a provider without a credential check.
var ErrCheckUnsupported = errors.New("credential check not supported")

var errRotationInProgress = errutil.BadRequest("A rotation is already in progress. Please try again shortly.")

func (s *Service) assertNotRotating(ctx context.Context, id uuid.UUID, message string) error {
	rotating, err := s.deps.Locks.IsRotating(ctx, id)
	if err != nil {
		return err
	}
	if rotating {
		return errutil.BadRequest("%s", message)
	}
	return nil
}

type rotateOptions struct {
	// actor is nil for a scheduled rotation, which is audited as the platform.
	actor        *auth.Identity
	jobID        *string
	manual       bool
	finalAttempt bool
	notify       bool
}

// rotate reissues the inactive credentials and makes them active (rotateGeneratedCredentials). A
// final failed attempt is recorded on the rotation.
func (s *Service) rotate(ctx context.Context, r *models.Rotation, opts rotateOptions) (*models.Rotation, error) {
	release, err := s.deps.Locks.LockRotation(ctx, r.ID())
	if err != nil {
		if errors.Is(err, ErrLockHeld) {
			return nil, errRotationInProgress
		}
		return nil, err
	}
	defer release()

	rotated, err := s.reissue(ctx, r, opts)
	if err == nil {
		s.deps.Metrics.RecordOutcome(ctx, r.Type(), true, opts.finalAttempt)
		return rotated, nil
	}
	s.deps.Metrics.RecordOutcome(ctx, r.Type(), false, opts.finalAttempt)
	message := models.ParseErrorMessage(errorMessage(err))
	if !opts.finalAttempt {
		return nil, err
	}
	encrypted, encErr := s.deps.Cipher.Encrypt(ctx, r.ProjectID(), []byte(message))
	if encErr != nil {
		return nil, errors.Join(err, encErr)
	}
	wasHealthy := r.MarkFailed(encrypted, opts.jobID, s.now(), s.deps.Clock)
	saveErr := s.deps.Runner.Run(ctx, func(ctx context.Context, rotations store.Store, _ *pgtx.Tx) error {
		_, err := rotations.Save(ctx, r)
		return err
	})
	if saveErr != nil {
		return nil, errors.Join(err, saveErr)
	}
	if wasHealthy {
		s.deps.Metrics.RecordStatusChange(ctx, r.Type(), "failed")
	}
	if opts.notify {
		if qErr := s.deps.Queue.EnqueueFailureNotification(ctx, FailedRotation{ID: r.ID(), Name: r.Name(), Type: string(r.Type()), ProjectID: r.ProjectID()}); qErr != nil {
			s.logger.ErrorContext(ctx, "failed to queue secret rotation failure notification", "rotationId", r.ID(), "error", qErr)
		}
	}
	return nil, errors.New(message)
}

func (s *Service) reissue(ctx context.Context, r *models.Rotation, opts rotateOptions) (*models.Rotation, error) {
	creds, err := s.credentials(ctx, r)
	if err != nil {
		return nil, err
	}
	for len(creds) < models.MaxGeneratedCredentials {
		creds = append(creds, nil)
	}
	target := targetOf(r)
	inactive := r.InactiveIndex()
	fresh, err := s.deps.Providers.Rotate(ctx, target, creds[r.ActiveIndex()], creds[inactive])
	if err != nil {
		return nil, err
	}
	creds[inactive] = fresh
	encrypted, err := s.encryptCredentials(ctx, r.ProjectID(), creds)
	if err != nil {
		return nil, err
	}
	values, err := s.deps.Providers.SecretsPayload(target, fresh)
	if err != nil {
		return nil, err
	}
	loc, orgID := r.Location(), r.Connection().OrgID
	sealed, err := s.deps.Secrets.Seal(ctx, loc.ProjectID, orgID, values)
	if err != nil {
		return nil, err
	}
	now := s.now()
	var saved *models.Rotation
	recovered := false
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, rotations store.Store, tx *pgtx.Tx) error {
		if err := s.deps.Secrets.UpdateValues(ctx, tx, SecretsWrite{Location: loc, OrgID: orgID, Values: sealed}); err != nil {
			return err
		}
		recovered = r.MarkRotated(models.RotatedInput{EncryptedGeneratedCredentials: encrypted, IsManualRotation: opts.manual, JobID: opts.jobID, Now: now}, s.deps.Clock)
		saved, err = rotations.Save(ctx, r)
		return err
	})
	if err != nil {
		return nil, err
	}
	if recovered {
		s.deps.Metrics.RecordStatusChange(ctx, r.Type(), "healthy")
	}
	var params, mapping any
	_ = json.Unmarshal(r.Parameters(), &params)
	_ = json.Unmarshal(r.SecretsMapping().JSON(), &mapping)
	in := &auditlog.RecordInput{
		ProjectID: loc.ProjectID,
		Event: auditlog.Event{Type: auditlog.EventTypeSecretRotationRotateSecrets, Metadata: auditlog.RotateSecretRotationEventMetadata{
			Type: string(r.Type()), RotationID: r.ID().String(), ConnectionID: r.Connection().ID.String(),
			FolderID: loc.FolderID.String(), Parameters: params, SecretsMapping: mapping,
			Status: string(models.StatusSuccess), OccurredAt: now, JobID: opts.jobID,
		}},
	}
	if opts.actor == nil {
		platform := auditlog.PlatformActor()
		in.Actor = &platform
	}
	s.deps.Audit.Record(ctx, opts.actor, in)
	if err := s.deps.Secrets.AfterChange(ctx, orgID, loc); err != nil {
		return nil, err
	}
	return saved, nil
}

// asRotationError turns a provider failure into the message the TS backend sends.
func asRotationError(err error) error {
	var e *errutil.Error
	if errors.As(err, &e) && e.Status < 500 {
		return err
	}
	return errutil.BadRequest("%s", models.ParseErrorMessage(errorMessage(err)))
}

func asNameTaken(err error, name, secretPath string) error {
	if errors.Is(err, store.ErrNameTaken) {
		return models.NameTakenError(name, secretPath)
	}
	return err
}

func errorMessage(err error) string {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Message
	}
	return err.Error()
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

func itoa(n int) string { return strconv.Itoa(n) }

// ReconcileResult is a local account rotation whose active password was reset through the app connection.
type ReconcileResult struct {
	View       *View
	Message    string
	Reconciled bool
}

// ReconcileLocalAccount resets the active password of a login-as-target local account rotation with
// the app connection's credentials, for when the stored password no longer works
// (reconcileLocalAccountRotation). The active credential is replaced in place and only its password
// secret is written.
func (s *Service) ReconcileLocalAccount(ctx context.Context, actor *auth.Identity, rotationType models.Type, id uuid.UUID) (*ReconcileResult, error) {
	if err := s.assertPlan(ctx, actor, "Failed to reconcile secret rotation due to plan restriction. Upgrade plan to reconcile secret rotations."); err != nil {
		return nil, err
	}
	r, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, errutil.NotFound(`Could not find Secret Rotation with ID "%s"`, id)
	}
	if !r.Type().IsLocalAccount() {
		return nil, errutil.BadRequest("Reconcile operation is only supported for Unix/Linux Local Account, Windows Local Account, and HP iLO Local Account rotations")
	}
	if err := s.assertOn(ctx, actor, r, project.SecretRotationActionRotateSecrets.Name()); err != nil {
		return nil, err
	}
	var params map[string]json.RawMessage
	if err := json.Unmarshal(r.Parameters(), &params); err != nil {
		return nil, errutil.InternalServer("Failed to read secret rotation parameters").WithErr(err)
	}
	var method string
	_ = json.Unmarshal(params["rotationMethod"], &method)
	if method != "login-as-target" {
		return nil, errutil.BadRequest("Reconcile operation is only supported for login-as-target mode Unix/Linux Local Account, Windows Local Account, and HP iLO Local Account rotations")
	}
	if err := r.Type().AssertSupported(); err != nil {
		return nil, err
	}
	creds, err := s.credentials(ctx, r)
	if err != nil {
		return nil, err
	}
	var active struct {
		Password string `json:"password"`
	}
	if r.ActiveIndex() < len(creds) {
		_ = json.Unmarshal(creds[r.ActiveIndex()], &active)
	}
	params["rotationMethod"] = json.RawMessage(`"login-as-root"`)
	target := targetOf(r)
	target.Type = rotationType
	if target.Parameters, err = json.Marshal(params); err != nil {
		return nil, err
	}
	temporary, _ := json.Marshal(map[string]string{"password": active.Password})
	fresh, err := s.deps.Providers.Issue(ctx, target, temporary)
	if err != nil {
		return nil, err
	}
	for len(creds) <= r.ActiveIndex() {
		creds = append(creds, nil)
	}
	creds[r.ActiveIndex()] = fresh
	encrypted, err := s.encryptCredentials(ctx, r.ProjectID(), creds)
	if err != nil {
		return nil, err
	}
	values, err := s.deps.Providers.SecretsPayload(target, fresh)
	if err != nil {
		return nil, err
	}
	passwordKey, _ := r.SecretsMapping().Key("password")
	var passwordValues []SecretValue
	for _, v := range values {
		if v.Key == passwordKey {
			passwordValues = append(passwordValues, v)
		}
	}
	loc, orgID := r.Location(), r.Connection().OrgID
	sealed, err := s.deps.Secrets.Seal(ctx, loc.ProjectID, orgID, passwordValues)
	if err != nil {
		return nil, err
	}
	var saved *models.Rotation
	recovered := false
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, rotations store.Store, tx *pgtx.Tx) error {
		if err := s.deps.Secrets.UpdateValues(ctx, tx, SecretsWrite{Location: loc, OrgID: orgID, Values: sealed}); err != nil {
			return err
		}
		recovered = r.MarkReconciled(encrypted, s.now())
		saved, err = rotations.Save(ctx, r)
		return err
	})
	if err != nil {
		return nil, err
	}
	if recovered {
		s.deps.Metrics.RecordStatusChange(ctx, rotationType, "healthy")
	}
	if err := s.deps.Secrets.AfterChange(ctx, orgID, loc); err != nil {
		return nil, err
	}
	view, err := s.view(ctx, saved)
	if err != nil {
		return nil, err
	}
	name := "Windows Local Account"
	if rotationType == models.TypeUnixLinuxLocalAccount {
		name = "Unix/Linux Local Account"
	}
	return &ReconcileResult{View: view, Message: name + " rotation credentials reconciled successfully", Reconciled: true}, nil
}
