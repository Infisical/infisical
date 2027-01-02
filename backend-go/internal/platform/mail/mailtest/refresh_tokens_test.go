package mailtest_test

import (
	"testing"

	"github.com/infisical/api/internal/platform/mail/mailtest"
)

func TestFakeRefreshTokens_Contract(t *testing.T) {
	mailtest.RunRefreshTokenRecordsContract(t, mailtest.NewFakeRefreshTokens())
}
