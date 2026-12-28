package pam

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// NewPostgresAccount creates a PostgreSQL account in a new folder, on a template bound to the gateway.
func NewPostgresAccount(tt *testing.T, tn *harness.Tenant, gw Gateway, opts ...Option) Account {
	tt.Helper()
	return NewAccount(tt, tn, fixture.OpenPostgresTarget(tt, tn), NewFolder(tt, tn), NewTemplate(tt, tn, gw, opts...))
}

// Session is a PAM session as the API reads it back.
type Session struct {
	ID           uuid.UUID  `json:"id"`
	AccountID    *uuid.UUID `json:"accountId"`
	AccountName  string     `json:"accountName"`
	UserID       *uuid.UUID `json:"userId"`
	IdentityID   *uuid.UUID `json:"identityId"`
	ActorEmail   string     `json:"actorEmail"`
	GatewayID    *uuid.UUID `json:"gatewayId"`
	FolderName   *string    `json:"folderName"`
	Reason       *string    `json:"reason"`
	Status       string     `json:"status"`
	AccessMethod string     `json:"accessMethod"`
	ExpiresAt    time.Time  `json:"expiresAt"`
	StartedAt    *time.Time `json:"startedAt"`
	EndedAt      *time.Time `json:"endedAt"`
}

func GetSession(tt *testing.T, c *api.ClientWithResponses, sessionID uuid.UUID) Session {
	tt.Helper()
	res, err := c.GetPamSessionWithResponse(tt.Context(), sessionID)
	require.NoError(tt, err)
	RequireStatus(tt, http.StatusOK, res)
	var out struct {
		Session Session `json:"session"`
	}
	require.NoError(tt, json.Unmarshal(res.Body, &out))
	return out.Session
}
