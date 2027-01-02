package service

import (
	"context"
	"encoding/base64"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmip/models"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// ErrKeyNameTaken is what Keys.Import returns when the project already has a key with that name.
var ErrKeyNameTaken = errors.New("kmip: key name already exists in the project")

// ImportedKey is key material a KMIP client registers.
type ImportedKey struct {
	OrgID     uuid.UUID
	ProjectID string
	Name      string
	Algorithm string
	Material  []byte
	// KmipMetadata is the raw JSON object, nil when the client sent none.
	KmipMetadata []byte
}

// Keys is the part of KMS Core the KMIP operations run on. KMIP only handles symmetric keys, so
// every lookup is limited to encrypt/decrypt keys.
type Keys interface {
	Generate(ctx context.Context, orgID uuid.UUID, projectID, algorithm string) (*kmsmodels.KmsKeyDetails, error)
	Import(ctx context.Context, key ImportedKey) (*kmsmodels.KmsKeyDetails, error)
	// FindInProject returns nil when the project has no such encrypt/decrypt key.
	FindInProject(ctx context.Context, projectID string, id uuid.UUID) (*kmsmodels.KmsKeyDetails, error)
	// ListNonReserved returns the project's customer-managed encrypt/decrypt keys.
	ListNonReserved(ctx context.Context, projectID string) ([]*kmsmodels.KmsKeyDetails, error)
	KeyMaterial(ctx context.Context, id uuid.UUID) ([]byte, error)
	Disable(ctx context.Context, id uuid.UUID) (*kmsmodels.KmsKeyDetails, error)
	// Delete reports false, and deletes nothing, when the key has delete protection.
	Delete(ctx context.Context, id uuid.UUID) (bool, error)
}

// OperationType names a KMIP operation in the operation metric.
type OperationType string

const (
	OperationCreate        OperationType = "create"
	OperationGet           OperationType = "get"
	OperationGetAttributes OperationType = "get_attributes"
	OperationActivate      OperationType = "activate"
	OperationRevoke        OperationType = "revoke"
	OperationDestroy       OperationType = "destroy"
	OperationLocate        OperationType = "locate"
	OperationRegister      OperationType = "register"
)

// OperationMetric is one performed KMIP operation. ObjectID and ObjectName are empty for locate.
type OperationMetric struct {
	Type       OperationType
	OrgID      uuid.UUID
	ProjectID  string
	ClientID   uuid.UUID
	ObjectID   string
	ObjectName string
}

// Metrics counts performed KMIP operations.
type Metrics interface {
	RecordKmipOperation(ctx context.Context, metric OperationMetric)
}

// Session is the KMIP client a relayed request acts as.
type Session struct {
	ProjectID string
	ClientID  uuid.UUID
}

// Object is a key as KMIP operations describe it.
type Object struct {
	ID        uuid.UUID
	Name      string
	Algorithm string
	IsActive  bool
	CreatedAt time.Time
	UpdatedAt time.Time
	// KmipMetadata is the raw JSON object, nil when the key has none.
	KmipMetadata []byte
	// Value is the base64 key material; only Get fills it.
	Value string
}

func objectOf(key *kmsmodels.KmsKeyDetails) *Object {
	return &Object{
		ID: key.ID, Name: key.Name, Algorithm: key.EncryptionAlgorithm, IsActive: !key.IsDisabled,
		CreatedAt: key.CreatedAt, UpdatedAt: key.UpdatedAt, KmipMetadata: key.KmipMetadata,
	}
}

// authorizeOperation checks the actor may relay KMIP requests and the client may perform the
// operation, in that order. label is the operation as the refusal names it.
func (s *Service) authorizeOperation(ctx context.Context, actor *auth.Identity, session Session, permission models.Permission, label string) error {
	if actor.Actor != auth.ActorTypeKmipServer {
		if err := s.deps.OrgPermission.AssertKmipProxy(ctx, actor); err != nil {
			return err
		}
	}
	client, err := s.deps.Store.FindClientInProject(ctx, session.ProjectID, session.ClientID)
	if err != nil {
		return err
	}
	// The spec routes resolve the client before any operation runs; one deleted in between has no permissions left.
	if client == nil || !client.May(permission) {
		return errutil.Forbidden("Client does not have sufficient permission to perform KMIP %s", label)
	}
	return nil
}

func (s *Service) record(ctx context.Context, actor *auth.Identity, session Session, operation OperationType, objectID, objectName string) {
	if s.deps.Metrics == nil {
		return
	}
	s.deps.Metrics.RecordKmipOperation(ctx, OperationMetric{
		Type: operation, OrgID: actor.OrgID, ProjectID: session.ProjectID, ClientID: session.ClientID,
		ObjectID: objectID, ObjectName: objectName,
	})
}

// managedKey loads a key a KMIP client may act on: a customer-managed, internal encrypt/decrypt key
// of the session's project. verb names the operation in the refusals ("get", "destroy", "revoke").
func (s *Service) managedKey(ctx context.Context, session Session, id uuid.UUID, verb string) (*kmsmodels.KmsKeyDetails, error) {
	key, err := s.deps.Keys.FindInProject(ctx, session.ProjectID, id)
	if err != nil {
		return nil, err
	}
	if key == nil {
		return nil, errutil.NotFound("Key with ID %s not found", id)
	}
	if key.IsReserved {
		return nil, errutil.BadRequest("Cannot %s reserved keys", verb)
	}
	if key.IsExternal {
		return nil, errutil.BadRequest("Cannot %s external keys", verb)
	}
	return key, nil
}

func (s *Service) KmipCreate(ctx context.Context, actor *auth.Identity, session Session, algorithm string) (*kmsmodels.KmsKeyDetails, error) {
	if err := s.authorizeOperation(ctx, actor, session, models.PermissionCreate, "create"); err != nil {
		return nil, err
	}
	key, err := s.deps.Keys.Generate(ctx, actor.OrgID, session.ProjectID, algorithm)
	if err != nil {
		return nil, err
	}
	s.record(ctx, actor, session, OperationCreate, key.ID.String(), key.Name)
	return key, nil
}

func (s *Service) KmipGet(ctx context.Context, actor *auth.Identity, session Session, id uuid.UUID) (*Object, error) {
	if err := s.authorizeOperation(ctx, actor, session, models.PermissionGet, "get"); err != nil {
		return nil, err
	}
	key, err := s.managedKey(ctx, session, id, "get")
	if err != nil {
		return nil, err
	}
	material, err := s.deps.Keys.KeyMaterial(ctx, key.ID)
	if err != nil {
		return nil, err
	}
	s.record(ctx, actor, session, OperationGet, key.ID.String(), key.Name)
	object := objectOf(key)
	object.Value = base64.StdEncoding.EncodeToString(material)
	return object, nil
}

func (s *Service) KmipGetAttributes(ctx context.Context, actor *auth.Identity, session Session, id uuid.UUID) (*Object, error) {
	if err := s.authorizeOperation(ctx, actor, session, models.PermissionGetAttributes, "get attributes"); err != nil {
		return nil, err
	}
	key, err := s.managedKey(ctx, session, id, "get")
	if err != nil {
		return nil, err
	}
	s.record(ctx, actor, session, OperationGetAttributes, key.ID.String(), key.Name)
	return objectOf(key), nil
}

func (s *Service) KmipDestroy(ctx context.Context, actor *auth.Identity, session Session, id uuid.UUID) (*Object, error) {
	if err := s.authorizeOperation(ctx, actor, session, models.PermissionDestroy, "destroy"); err != nil {
		return nil, err
	}
	key, err := s.managedKey(ctx, session, id, "destroy")
	if err != nil {
		return nil, err
	}
	if !key.IsDisabled {
		return nil, errutil.BadRequest("Cannot destroy active keys")
	}
	deleted, err := s.deps.Keys.Delete(ctx, key.ID)
	if err != nil {
		return nil, err
	}
	if !deleted {
		return nil, errutil.BadRequest("Key with ID %s has delete protection enabled. Disable delete protection on the key before destroying it.", id)
	}
	s.record(ctx, actor, session, OperationDestroy, key.ID.String(), key.Name)
	return objectOf(key), nil
}

// KmipActivate confirms a key is active. Keys are created active, and in KMIP a revoked object is
// deactivated for good, so activating one again is a lifecycle error rather than a no-op.
func (s *Service) KmipActivate(ctx context.Context, actor *auth.Identity, session Session, id uuid.UUID) (*Object, error) {
	if err := s.authorizeOperation(ctx, actor, session, models.PermissionActivate, "activate"); err != nil {
		return nil, err
	}
	key, err := s.deps.Keys.FindInProject(ctx, session.ProjectID, id)
	if err != nil {
		return nil, err
	}
	if key == nil {
		return nil, errutil.NotFound("Key with ID %s not found", id)
	}
	if key.IsDisabled {
		return nil, errutil.BadRequest("Key with ID %s is revoked and cannot be activated again", id)
	}
	s.record(ctx, actor, session, OperationActivate, key.ID.String(), key.Name)
	return objectOf(key), nil
}

func (s *Service) KmipRevoke(ctx context.Context, actor *auth.Identity, session Session, id uuid.UUID) (*Object, error) {
	if err := s.authorizeOperation(ctx, actor, session, models.PermissionRevoke, "revoke"); err != nil {
		return nil, err
	}
	key, err := s.managedKey(ctx, session, id, "revoke")
	if err != nil {
		return nil, err
	}
	revoked, err := s.deps.Keys.Disable(ctx, key.ID)
	if err != nil {
		return nil, err
	}
	s.record(ctx, actor, session, OperationRevoke, key.ID.String(), key.Name)
	return objectOf(revoked), nil
}

func (s *Service) KmipLocate(ctx context.Context, actor *auth.Identity, session Session) ([]*Object, error) {
	if err := s.authorizeOperation(ctx, actor, session, models.PermissionLocate, "locate"); err != nil {
		return nil, err
	}
	keys, err := s.deps.Keys.ListNonReserved(ctx, session.ProjectID)
	if err != nil {
		return nil, err
	}
	objects := make([]*Object, 0, len(keys))
	for _, key := range keys {
		if !key.IsExternal {
			objects = append(objects, objectOf(key))
		}
	}
	s.record(ctx, actor, session, OperationLocate, "", "")
	return objects, nil
}

type RegisterInput struct {
	// Key is the base64 key material.
	Key          string
	Name         string
	Algorithm    string
	KmipMetadata []byte
}

func (s *Service) KmipRegister(ctx context.Context, actor *auth.Identity, session Session, in RegisterInput) (*kmsmodels.KmsKeyDetails, error) {
	if err := s.authorizeOperation(ctx, actor, session, models.PermissionRegister, "register"); err != nil {
		return nil, err
	}
	// Node's base64 decoder skips what it cannot read instead of failing; the padded and raw forms cover real clients.
	material, err := base64.StdEncoding.DecodeString(in.Key)
	if err != nil {
		if material, err = base64.RawStdEncoding.DecodeString(in.Key); err != nil {
			return nil, errutil.BadRequest("Invalid key material: key must be base64 encoded")
		}
	}
	key, err := s.deps.Keys.Import(ctx, ImportedKey{
		OrgID: actor.OrgID, ProjectID: session.ProjectID, Name: in.Name, Algorithm: in.Algorithm,
		Material: material, KmipMetadata: in.KmipMetadata,
	})
	if errors.Is(err, ErrKeyNameTaken) {
		// Names are stored as slugs, so name the slug the new key collided on rather than what the client sent.
		return nil, errutil.BadRequest("A key with the name %q already exists in this project", kmsmodels.SlugifiedKeyName(in.Name))
	}
	if err != nil {
		return nil, err
	}
	s.record(ctx, actor, session, OperationRegister, key.ID.String(), key.Name)
	return key, nil
}
