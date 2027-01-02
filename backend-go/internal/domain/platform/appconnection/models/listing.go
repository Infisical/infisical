package models

import (
	"time"

	"github.com/google/uuid"
)

// RotationStatus is the outcome of a connection's last credential rotation.
type RotationStatus string

const (
	RotationStatusSuccess RotationStatus = "success"
	RotationStatusFailed  RotationStatus = "failed"
)

// RotationSummary is the rotation schedule the list shows next to a connection. Read-only.
type RotationSummary struct {
	RotationInterval             int
	RotateAtUTCHours             int
	RotateAtUTCMinutes           int
	RotationStatus               RotationStatus
	NextRotationAt               *time.Time
	EncryptedLastRotationMessage []byte
}

// ProjectSummary is the project a listed connection lives in. Read-only.
type ProjectSummary struct {
	ID   string
	Name string
	Type string
	Slug string
}

// Listing is a connection as the list shows it. Rotation and Project are nil when absent.
type Listing struct {
	Connection *AppConnection
	Rotation   *RotationSummary
	Project    *ProjectSummary
}

// GatewayConnection is a connection routed through a gateway or pool, as the gateway pages list it.
type GatewayConnection struct {
	ID          uuid.UUID
	Name        string
	App         Provider
	ProjectID   string
	ProjectName string
}
