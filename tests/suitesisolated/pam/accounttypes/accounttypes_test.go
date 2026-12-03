package accounttypes_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestPamAccountTypes_Create(t *testing.T) {
	h := harness.From(t)

	for _, kind := range kinds {
		t.Run(kind.AccountType, func(t *testing.T) {
			t.Run("should save an account whose password logs in and report it healthy", func(t *testing.T) {
				// Setup
				e := newEnv(t, h, kind)
				user, password := e.target.NewUser(t)

				// Action
				accountID := e.mustCreate(t, user, password)

				// Assert
				require.Equal(t, "healthy", e.checkHealth(t, accountID).JSON200.HeartbeatStatus)
				require.Equal(t, password, e.password(t, accountID))
			})

			t.Run("should give the server's reason when the password is wrong", func(t *testing.T) {
				// Setup
				e := newEnv(t, h, kind)
				user, password := e.target.NewUser(t)

				// Action
				res := e.create(t, user, password+"-wrong")

				// Assert
				if kind.VerifiesOnCreate {
					pam.RequireStatus(t, http.StatusBadRequest, res)
					msg := apierr.Message(res.Base().Body)
					require.True(t, strings.HasPrefix(msg, "Connection test failed: "), msg)
					require.Contains(t, msg, kind.Refusal)
					require.Empty(t, e.accountIDs(t))
					return
				}
				pam.RequireStatus(t, http.StatusOK, res)
				health := e.checkHealth(t, e.accountIDs(t)[0]).JSON200
				require.Equal(t, "invalid-credentials", health.HeartbeatStatus)
				require.Contains(t, *health.Message, kind.Refusal)
			})
		})
	}
}

func TestPamAccountTypes_Update(t *testing.T) {
	h := harness.From(t)

	for _, kind := range kinds {
		t.Run(kind.AccountType, func(t *testing.T) {
			t.Run("should store a password changed on the server and report it healthy", func(t *testing.T) {
				// Setup
				e := newEnv(t, h, kind)
				user, password := e.target.NewUser(t)
				accountID := e.mustCreate(t, user, password)
				changed := password + "Z2"
				e.target.SetPassword(t, user, changed)

				// Action
				res, err := e.routes.update(t.Context(), e.tn.Admin.API, accountID,
					pam.JSONBody(t, map[string]any{"credentials": e.target.Credentials(user, changed)}))

				// Assert
				require.NoError(t, err)
				pam.RequireStatus(t, http.StatusOK, res)
				require.Equal(t, changed, e.password(t, accountID))
				require.Equal(t, "healthy", e.checkHealth(t, accountID).JSON200.HeartbeatStatus)
			})
		})
	}
}

func TestPamAccountTypes_Delete(t *testing.T) {
	h := harness.From(t)

	for _, kind := range kinds {
		t.Run(kind.AccountType, func(t *testing.T) {
			t.Run("should remove the account through its type's route", func(t *testing.T) {
				// Setup
				e := newEnv(t, h, kind)
				user, password := e.target.NewUser(t)
				accountID := e.mustCreate(t, user, password)

				// Action
				res, err := e.routes.del(t.Context(), e.tn.Admin.API, accountID)

				// Assert
				require.NoError(t, err)
				pam.RequireStatus(t, http.StatusOK, res)
				require.Empty(t, e.accountIDs(t))
			})
		})
	}
}

func TestPamAccountTypes_Rotate(t *testing.T) {
	h := harness.From(t)

	for _, kind := range kinds {
		if !kind.Rotates {
			continue
		}
		t.Run(kind.AccountType, func(t *testing.T) {
			t.Run("should store a new password that logs in and retire the old one when an admin account rotates it", func(t *testing.T) {
				// Setup
				e := newEnv(t, h, kind)
				user, password := e.target.NewUser(t)
				accountID := e.mustCreate(t, user, password)
				adminID := e.mustCreate(t, kind.AdminUser, kind.AdminPassword)
				set, err := e.tn.Admin.API.SetPamAccountRotationAccountWithResponse(t.Context(), accountID,
					api.SetPamAccountRotationAccountJSONRequestBody{RotationAccountId: &adminID})
				require.NoError(t, err)
				pam.RequireStatus(t, http.StatusOK, set)

				// Action
				res, err := e.tn.Admin.API.RotatePamAccountCredentialsWithResponse(t.Context(), accountID)

				// Assert
				require.NoError(t, err)
				pam.RequireStatus(t, http.StatusOK, res)
				require.Equal(t, "success", res.JSON200.RotationStatus)
				rotated := e.password(t, accountID)
				require.NotEqual(t, password, rotated)
				require.NoError(t, e.target.Login(t, user, rotated), "the rotated password")
				require.Error(t, e.target.Login(t, user, password), "the password before rotation")
			})
		})
	}
}
