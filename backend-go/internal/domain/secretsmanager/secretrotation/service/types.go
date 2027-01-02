package service

import (
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/platform/auth"
)

// ErrLockHeld is returned by Locks.LockRotation while another pod rotates the same rotation.
var ErrLockHeld = errors.New("secret rotation lock held")

// Target is what a provider needs to act for a rotation.
type Target struct {
	Type             models.Type
	ConnectionID     uuid.UUID
	Parameters       json.RawMessage
	SecretsMapping   models.SecretsMapping
	ActiveIndex      int
	RotationInterval int
	Location         models.Location
}

func targetOf(r *models.Rotation) *Target {
	rec := r.Record()
	return &Target{
		Type: rec.Type, ConnectionID: rec.Connection.ID, Parameters: rec.Parameters, SecretsMapping: rec.SecretsMapping,
		ActiveIndex: rec.ActiveIndex, RotationInterval: rec.RotationInterval, Location: rec.Location,
	}
}

// SecretValue is one mapped secret and the value a credential gives it.
type SecretValue struct {
	Key   string
	Value string
}

// SealedSecret is a mapped secret value encrypted with the project's data key, with its project and
// organization blind indexes. Sealing reaches the KMS, so it happens before a transaction opens.
type SealedSecret struct {
	Key            string
	EncryptedValue []byte
	BlindIndex     string
	OrgBlindIndex  string
}

// SecretsWrite sets the values of the shared secrets a rotation maps in its folder.
type SecretsWrite struct {
	Location models.Location
	OrgID    uuid.UUID
	// Actor is nil when Infisical writes on nobody's behalf (a scheduled rotation).
	Actor  *auth.Identity
	Values []SealedSecret
}

// SecretsRename renames mapped secrets in place, keyed by their current name.
type SecretsRename struct {
	Location models.Location
	OrgID    uuid.UUID
	Actor    *auth.Identity
	NewKeys  map[string]string
}

// SecretsMove moves mapped secrets, and their versions, to another folder.
type SecretsMove struct {
	From, To models.Location
	OrgID    uuid.UUID
	Actor    *auth.Identity
	Keys     []string
	// OverwriteKeys are the destination secrets deleted first.
	OverwriteKeys []string
}

// RotationJob is a queued rotation (TQueueSecretRotationV2RotateSecrets).
type RotationJob struct {
	RotationID       uuid.UUID `json:"rotationId"`
	QueuedAt         time.Time `json:"queuedAt"`
	IsManualRotation bool      `json:"isManualRotation,omitempty"`
}

// FailedRotation names the rotation a failure notification is about.
type FailedRotation struct {
	ID        uuid.UUID `json:"id"`
	Name      string    `json:"name"`
	Type      string    `json:"type"`
	ProjectID string    `json:"projectId"`
}
