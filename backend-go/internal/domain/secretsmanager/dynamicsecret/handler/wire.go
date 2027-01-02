package handler

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
)

// Metadata is one entry of ResourceMetadataNonEncryptionSchema.
type Metadata struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// DynamicSecret is SanitizedDynamicSecretSchema.
type DynamicSecret struct {
	ID                uuid.UUID  `json:"id"`
	Name              string     `json:"name"`
	Version           int        `json:"version"`
	Type              string     `json:"type"`
	DefaultTTL        string     `json:"defaultTTL"`
	MaxTTL            *string    `json:"maxTTL"`
	FolderID          uuid.UUID  `json:"folderId"`
	Status            *string    `json:"status"`
	StatusDetails     *string    `json:"statusDetails"`
	CreatedAt         time.Time  `json:"createdAt"`
	UpdatedAt         time.Time  `json:"updatedAt"`
	ProjectGatewayID  *uuid.UUID `json:"projectGatewayId"`
	GatewayID         *uuid.UUID `json:"gatewayId"`
	UsernameTemplate  *string    `json:"usernameTemplate"`
	GatewayV2ID       *uuid.UUID `json:"gatewayV2Id"`
	GatewayPoolID     *uuid.UUID `json:"gatewayPoolId"`
	RevocationFailing bool       `json:"revocationFailing"`
	// Metadata is present only where the TS DAL joined resource_metadata (get, list, lease creation).
	Metadata *[]Metadata `json:"metadata,omitempty"`
}

// DynamicSecretWithInputs adds the redacted provider inputs.
type DynamicSecretWithInputs struct {
	DynamicSecret
	Inputs any `json:"inputs"`
}

// Lease is SanitizedDynamicSecretLeaseSchema.
type Lease struct {
	ID               uuid.UUID `json:"id"`
	Version          int       `json:"version"`
	ExternalEntityID string    `json:"externalEntityId"`
	ExpireAt         time.Time `json:"expireAt"`
	Status           *string   `json:"status"`
	StatusDetails    *string   `json:"statusDetails"`
	DynamicSecretID  uuid.UUID `json:"dynamicSecretId"`
	CreatedAt        time.Time `json:"createdAt"`
	UpdatedAt        time.Time `json:"updatedAt"`
	Config           any       `json:"config"`
}

// LeaseWithDynamicSecret is the lease returned by getDynamicSecretLease.
type LeaseWithDynamicSecret struct {
	Lease
	DynamicSecret LeaseDynamicSecret `json:"dynamicSecret"`
}

// LeaseDynamicSecret is the subset of dynamic secret columns the TS lease findById selects; the
// gateway and username template keys are absent rather than null.
type LeaseDynamicSecret struct {
	ID                uuid.UUID `json:"id"`
	Name              string    `json:"name"`
	Version           int       `json:"version"`
	Type              string    `json:"type"`
	DefaultTTL        string    `json:"defaultTTL"`
	MaxTTL            *string   `json:"maxTTL"`
	FolderID          uuid.UUID `json:"folderId"`
	Status            *string   `json:"status"`
	StatusDetails     *string   `json:"statusDetails"`
	RevocationFailing bool      `json:"revocationFailing"`
	CreatedAt         time.Time `json:"createdAt"`
	UpdatedAt         time.Time `json:"updatedAt"`
}

func toDynamicSecret(ds *models.DynamicSecret) DynamicSecret {
	r := ds.Record()
	out := DynamicSecret{
		ID: r.ID, Name: r.Name, Version: r.Version, Type: string(r.Type), DefaultTTL: r.DefaultTTL, MaxTTL: r.MaxTTL,
		FolderID: r.FolderID, Status: r.Status, StatusDetails: r.StatusDetails, CreatedAt: r.CreatedAt,
		UpdatedAt: r.UpdatedAt, ProjectGatewayID: r.ProjectGatewayID, GatewayID: r.GatewayID,
		UsernameTemplate: r.UsernameTemplate, GatewayV2ID: r.GatewayV2ID, GatewayPoolID: r.GatewayPoolID,
		RevocationFailing: r.RevocationFailing,
	}
	return out
}

func toDynamicSecretWithMetadata(ds *models.DynamicSecret) DynamicSecret {
	out := toDynamicSecret(ds)
	metadata := make([]Metadata, len(ds.Metadata()))
	for i, m := range ds.Metadata() {
		metadata[i] = Metadata{Key: m.Key, Value: m.Value}
	}
	out.Metadata = &metadata
	return out
}

func toLeaseDynamicSecret(ds *models.DynamicSecret) LeaseDynamicSecret {
	r := ds.Record()
	return LeaseDynamicSecret{
		ID: r.ID, Name: r.Name, Version: r.Version, Type: string(r.Type), DefaultTTL: r.DefaultTTL, MaxTTL: r.MaxTTL,
		FolderID: r.FolderID, Status: r.Status, StatusDetails: r.StatusDetails, RevocationFailing: r.RevocationFailing,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
}

func toLease(lease *models.Lease) Lease {
	r := lease.Record()
	return Lease{
		ID: r.ID, Version: r.Version, ExternalEntityID: r.ExternalEntityID, ExpireAt: r.ExpireAt, Status: r.Status,
		StatusDetails: r.StatusDetails, DynamicSecretID: r.DynamicSecretID, CreatedAt: r.CreatedAt,
		UpdatedAt: r.UpdatedAt, Config: rawJSON(r.Config),
	}
}

func rawJSON(b []byte) any {
	if len(b) == 0 {
		return nil
	}
	return json.RawMessage(b)
}
