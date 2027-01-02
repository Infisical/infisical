package errutil

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestDomainRefusals_NamesStatusesAndDefaultMessages(t *testing.T) {
	quota := DailyQuotaExceeded("")
	assert.Equal(t, 429, quota.Status)
	assert.Equal(t, "DailyQuotaExceeded", quota.Name)
	assert.Equal(t, "The daily quota has been used up. Try again after 00:00 UTC.", quota.Message)
	assert.Equal(t, "100 invites a day", DailyQuotaExceeded("%d invites a day", 100).Message)

	busy := ServerBusy("")
	assert.Equal(t, 503, busy.Status)
	assert.Equal(t, "ServerBusy", busy.Name)
	assert.Equal(t, "Infisical is handling too many requests right now. Please try again in a second", busy.Message)

	boundary := PermissionBoundary("Cannot grant more than you hold")
	assert.Equal(t, 403, boundary.Status)
	assert.Equal(t, "PermissionBoundaryError", boundary.Name)

	rules := []map[string]any{{"action": "edit", "subject": "secrets"}}
	denied := PermissionDenied("edit", "secrets", rules)
	assert.Equal(t, 403, denied.Status)
	assert.Equal(t, "PermissionDenied", denied.Name)
	assert.Equal(t, "You are not allowed to edit on secrets", denied.Message)
	assert.Equal(t, rules, denied.Details)
}
