package models_test

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/incidentcontacts/models"
)

func TestNew(t *testing.T) {
	orgID := uuid.New()
	now := time.Now()

	contact, err := models.New(orgID, "  security@example.com ", now)

	require.NoError(t, err)
	require.Equal(t, "security@example.com", contact.Email())
	require.Equal(t, orgID, contact.OrgID())
	require.Equal(t, now, contact.Record().CreatedAt)
}

func TestNewRefusesAnInvalidAddress(t *testing.T) {
	for _, address := range []string{"", "not-an-email", "a@b", ".a@example.com", "a..b@example.com", "a b@example.com"} {
		_, err := models.New(uuid.New(), address, time.Now())
		require.EqualError(t, err, "Invalid incident contact email", address)
	}
}
