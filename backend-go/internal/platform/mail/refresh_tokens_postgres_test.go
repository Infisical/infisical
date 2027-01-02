//go:build integration

package mail_test

import (
	"testing"

	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/mail/mailtest"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresRefreshTokens_Contract(t *testing.T) {
	db := pgtest.New(t)
	mailtest.RunRefreshTokenRecordsContract(t, mail.NewPostgresRefreshTokens(pgtx.PoolConn(db)))
}
