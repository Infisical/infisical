package service

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

type RotationDeps struct {
	Queue     queue.Producer
	Providers map[models.RotationStrategy]registry.RotationProviderFactory
	Locker    RotationLocker
	Timing    models.RotationTiming
	// Failures tells the connection's admins that a scheduled rotation gave up.
	Failures RotationFailureDeps
}

type RotationFailure struct {
	ConnectionID   uuid.UUID               `json:"connectionId"`
	ConnectionName string                  `json:"connectionName"`
	OrgID          uuid.UUID               `json:"orgId"`
	ProjectID      string                  `json:"projectId,omitempty"`
	Strategy       models.RotationStrategy `json:"strategy"`
	AttemptedAt    time.Time               `json:"lastRotationAttemptedAt"`
}

type rotationJob struct {
	RotationID   uuid.UUID `json:"rotationId"`
	ConnectionID uuid.UUID `json:"connectionId"`
	QueuedAt     time.Time `json:"queuedAt"`
	Manual       bool      `json:"isManualRotation,omitempty"`
}

func (s *Service) rotationProvider(strategy models.RotationStrategy, c *models.AppConnection) (registry.RotationProvider, error) {
	factory := s.deps.Rotation.Providers[strategy]
	if factory == nil {
		return nil, rotationProviderUnavailable()
	}
	return factory(c), nil
}

func rotationProviderUnavailable() error {
	return errutil.NotImplemented("Credential rotation provider is not available in this server yet")
}

type preparedRotation struct {
	rotation             *models.CredentialRotation
	encryptedCredentials []byte
	afterCommit          func(context.Context)
}

func (s *Service) prepareRotation(ctx context.Context, c *models.AppConnection, strategy models.RotationStrategy, schedule models.RotationSchedule, credentials models.Credentials) (*preparedRotation, error) {
	if strategy == "" {
		return nil, errutil.BadRequest("Credential rotation is not supported for %s connections with %s method", c.Provider(), c.Method())
	}
	provider, err := s.rotationProvider(strategy, c)
	if err != nil {
		return nil, err
	}
	initial, err := provider.IssueInitial(ctx, credentials, schedule.Interval())
	if err != nil {
		return nil, err
	}
	config, err := s.encryptJSON(ctx, c.Scope(), initial.Config)
	if err != nil {
		return nil, err
	}
	generated, err := s.encryptJSON(ctx, c.Scope(), initial.Generated)
	if err != nil {
		return nil, err
	}
	encrypted, err := s.encryptJSON(ctx, c.Scope(), initial.Credentials)
	if err != nil {
		return nil, err
	}
	rotation, err := models.NewCredentialRotation(&models.CredentialRotationRecord{
		ConnectionID: c.ID(), Strategy: strategy, Schedule: schedule,
		EncryptedConfig: config, EncryptedGenerated: generated,
	}, rotationNow(), s.deps.Rotation.Timing)
	if err != nil {
		return nil, err
	}
	var afterCommit func(context.Context)
	if initial.AfterCommit != nil {
		afterCommit = func(ctx context.Context) {
			if err := initial.AfterCommit(ctx); err != nil {
				s.logger.WarnContext(ctx, "Could not revoke the original app connection credential", slog.String("connectionId", c.ID().String()))
			}
		}
	}
	return &preparedRotation{rotation: rotation, encryptedCredentials: encrypted, afterCommit: afterCommit}, nil
}

func rotationNow() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }

func completeSchedule(change *models.RotationScheduleChange) (models.RotationSchedule, error) {
	if change.Interval == nil || change.At == nil {
		return models.RotationSchedule{}, errutil.BadRequest("Rotation interval and schedule are required when enabling rotation")
	}
	return models.NewRotationSchedule(*change.Interval, *change.At)
}

func (s *Service) RotateCredentials(ctx context.Context, actor *auth.Identity, app models.Provider, connectionID uuid.UUID, projectScope string) (*models.Revealed, error) {
	if err := registry.WriteError(app); err != nil {
		return nil, err
	}
	connection, err := s.getVisible(ctx, actor, connectionID, projectScope)
	if err != nil {
		return nil, err
	}
	if err := connection.AssertProvider(app); err != nil {
		return nil, err
	}
	if err := s.assert(ctx, actor, ActionRotateCredentials, connection, nil); err != nil {
		return nil, err
	}
	if err := registry.WriteError(connection.Provider()); err != nil {
		return nil, err
	}

	connection, err = s.deps.Store.FindByID(ctx, connectionID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if connection == nil {
		return nil, errutil.NotFound("Connection %s not found", connectionID)
	}
	rotation, err := s.findRotation(ctx, connectionID)
	if err != nil {
		return nil, err
	}
	if rotation == nil {
		return nil, errutil.NotFound("Credential rotation is not configured for this connection")
	}
	if s.deps.Rotation.Providers[rotation.Record().Strategy] == nil {
		return nil, rotationProviderUnavailable()
	}
	if s.deps.Rotation.Queue == nil {
		return nil, errutil.NotImplemented("Credential rotation queue is not available in this server yet")
	}
	now := rotationNow()
	id := rotation.Record().ID
	err = s.deps.Rotation.Queue.Enqueue(ctx, queue.QueueAppConnectionCredentialRotationRotate, queue.JobAppConnectionCredentialRotationRotate,
		rotationJob{RotationID: id, ConnectionID: connectionID, QueuedAt: now, Manual: true},
		queue.JobOptions{JobID: fmt.Sprintf("app-connection-credential-rotation-manual-%s-%d", id, now.UnixMilli())})
	if err != nil {
		return nil, err
	}
	return s.FindByID(ctx, actor, app, connectionID, projectScope)
}

func (s *Service) findRotation(ctx context.Context, connectionID uuid.UUID) (*models.CredentialRotation, error) {
	if s.deps.Rotations == nil {
		return nil, nil
	}
	return s.deps.Rotations.FindByConnection(ctx, connectionID, pgtx.Replica)
}

func (s *Service) QueueDueRotations(ctx context.Context) error {
	now := rotationNow()
	timing := s.deps.Rotation.Timing
	due, err := s.deps.Rotations.ListDue(ctx, timing.NextSlot(now, models.RotateAtUTC{}))
	if err != nil {
		return err
	}
	for _, rotation := range due {
		rec := rotation.Record()
		payload := rotationJob{RotationID: rec.ID, ConnectionID: rec.ConnectionID, QueuedAt: now}
		if timing.Test {
			if err := s.runRotation(ctx, &payload, uuid.NewString(), true); err != nil {
				return err
			}
			continue
		}
		attempts := 5
		if timing.Development {
			attempts = 1
		}
		opts := queue.JobOptions{
			JobID: "app-connection-credential-rotation-rotate-" + rec.ID.String(), Attempts: attempts,
			Backoff: &queue.Backoff{Type: queue.BackoffExponential, Delay: time.Second},
			Delay:   time.Until(*rec.NextRotationAt),
		}
		if err := s.deps.Rotation.Queue.Enqueue(ctx, queue.QueueAppConnectionCredentialRotationRotate, queue.JobAppConnectionCredentialRotationRotate, payload, opts); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) HandleRotationJob(ctx context.Context, job *queue.Job) error {
	var payload rotationJob
	if err := job.Decode(&payload); err != nil {
		return err
	}
	id := job.ID
	if id == "" {
		id = uuid.NewString()
	}
	return s.runRotation(ctx, &payload, id, job.AttemptsMade+1 >= job.MaxAttempts)
}

func (s *Service) HandleRotationScheduleJob(ctx context.Context, job *queue.Job) error {
	switch job.Name {
	case queue.JobAppConnectionCredentialRotationQueueRotations:
		return s.QueueDueRotations(ctx)
	case queue.JobAppConnectionCredentialRotationSendNotification:
		var payload RotationFailure
		if err := job.Decode(&payload); err != nil {
			return err
		}
		return s.sendRotationFailure(ctx, &payload)
	default:
		return nil
	}
}

func (s *Service) runRotation(ctx context.Context, job *rotationJob, jobID string, final bool) (err error) {
	release, err := s.deps.Rotation.Locker.LockRotation(ctx, job.RotationID)
	if err != nil {
		return err
	}
	defer func() {
		if releaseErr := release(ctx); releaseErr != nil && err == nil {
			err = releaseErr
		}
	}()

	rotation, err := s.deps.Rotations.FindByID(ctx, job.RotationID, pgtx.Primary)
	if err != nil || rotation == nil {
		return err
	}
	rec := rotation.Record()
	connection, err := s.deps.Store.FindByID(ctx, rec.ConnectionID, pgtx.Primary)
	if err != nil || connection == nil {
		return err
	}
	if registry.WriteError(connection.Provider()) != nil || (!job.Manual && !connection.IsAutoRotationEnabled()) || rotation.IsStale(job.QueuedAt) {
		return nil
	}
	provider, err := s.rotationProvider(rec.Strategy, connection)
	if err != nil {
		return err
	}
	outcome := models.RotationOutcome{Now: rotationNow(), JobID: jobID, Enabled: connection.IsAutoRotationEnabled(), Manual: job.Manual, Timing: s.deps.Rotation.Timing}
	if err := s.issueRotation(ctx, provider, connection, rotation, &outcome); err != nil {
		failed := models.RestoreCredentialRotation(&rec)
		message := []rune("Infisical encountered an issue while rotating credentials: " + err.Error())
		if len(message) > 1024 {
			message = append(message[:1021], '.', '.', '.')
		}
		encrypted, encErr := s.deps.Cipher.Encrypt(ctx, connection.Scope(), []byte(string(message)))
		if encErr != nil {
			return encErr
		}
		failed.RecordFailure(outcome, encrypted)
		if saveErr := s.deps.Rotations.Save(ctx, failed); saveErr != nil {
			return saveErr
		}
		if final {
			payload := &RotationFailure{
				ConnectionID: rec.ConnectionID, ConnectionName: connection.Record().Name, OrgID: connection.Scope().OrgID,
				ProjectID: connection.ProjectID(), Strategy: rec.Strategy, AttemptedAt: outcome.Now,
			}
			opts := queue.JobOptions{JobID: fmt.Sprintf("app-connection-credential-rotation-notification-%s-%d", rec.ID, rotationNow().UnixMilli())}
			if enqueueErr := s.deps.Rotation.Queue.Enqueue(ctx, queue.QueueAppConnectionCredentialRotation, queue.JobAppConnectionCredentialRotationSendNotification, payload, opts); enqueueErr != nil {
				return enqueueErr
			}
		}
		return err
	}
	return nil
}

func (s *Service) issueRotation(ctx context.Context, provider registry.RotationProvider, connection *models.AppConnection, rotation *models.CredentialRotation, outcome *models.RotationOutcome) error {
	rec := rotation.Record()
	credentials, err := s.decryptCredentials(ctx, connection)
	if err != nil {
		return err
	}
	config, err := s.deps.Cipher.Decrypt(ctx, connection.Scope(), rec.EncryptedConfig)
	if err != nil {
		return err
	}
	plainSlots, err := s.deps.Cipher.Decrypt(ctx, connection.Scope(), rec.EncryptedGenerated)
	if err != nil {
		return err
	}
	var slots [models.GeneratedCredentialSlots]json.RawMessage
	if err := json.Unmarshal(plainSlots, &slots); err != nil {
		return errutil.BadRequest("Failed to parse generated credentials")
	}
	index := rotation.InactiveIndex()
	old := slots[index]
	generated, updated, err := provider.Issue(ctx, config, credentials, rec.Schedule.Interval(), index)
	if err != nil {
		return err
	}
	slots[index] = generated
	encryptedSlots, err := s.encryptJSON(ctx, connection.Scope(), slots)
	if err != nil {
		return err
	}
	encrypted, err := s.encryptJSON(ctx, connection.Scope(), updated)
	if err != nil {
		return err
	}
	previous := connection.EncryptedCredentials()
	connection.ReplaceCredentials(encrypted)
	rotation.RecordSuccess(*outcome, encryptedSlots)
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		saved, err := st.Connections.Save(ctx, connection, previous)
		if err != nil {
			return err
		}
		if saved == nil {
			return errutil.Conflict("App connection credentials changed during rotation")
		}
		if err := st.Rotations.Save(ctx, rotation); err != nil {
			return err
		}
		if len(old) != 0 && string(old) != "null" {
			tx.AfterCommit(func(ctx context.Context) {
				if err := provider.Revoke(ctx, config, old, credentials); err != nil {
					s.logger.WarnContext(ctx, "Could not revoke old app connection credential", slog.String("rotationId", rec.ID.String()))
				}
			})
		}
		return nil
	})
}
