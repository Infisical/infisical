package service

import (
	"context"

	"github.com/google/uuid"
)

// Account is a PAM account as a session needs it: where it lives, how it is routed, its template's
// policies and settings, and its decrypted connection details and credentials.
type Account struct {
	ID          uuid.UUID
	Name        string
	ProjectID   string
	FolderID    *uuid.UUID
	FolderName  *string
	AccountType string

	// The account's own gateway or pool, falling back to its template's.
	GatewayID     *uuid.UUID
	GatewayPoolID *uuid.UUID
	// RecordingConnectionID is the account's recording app connection, falling back to its template's.
	RecordingConnectionID *uuid.UUID
	SettingsOverrides     map[string]any

	TemplatePolicies map[string]any
	TemplateSettings map[string]any

	ConnectionDetails map[string]any
	Credentials       map[string]any
	// InternalMetadata is nil when the account stores none.
	InternalMetadata map[string]any
}

// AccountSecrets loads an account with its decrypted details. Both return (nil, nil) when absent.
type AccountSecrets interface {
	FindByID(ctx context.Context, accountID uuid.UUID) (*Account, error)
	FindByPath(ctx context.Context, projectID, folderName, accountName string) (account *Account, folderFound bool, err error)
}
