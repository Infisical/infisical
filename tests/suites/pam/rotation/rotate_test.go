package rotation_test

import (
	"net/http"
	"strings"
	"testing"
	"unicode"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestPamRotation_Rotate(t *testing.T) {
	t.Parallel()

	t.Run("should store a new password that logs in, retire the old one, and record success with a healthy check when the account rotates itself", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOnline(t)
		acct := e.account(t)
		mustSetRotationAccount(t, e.tn.Admin, acct.ID, acct.ID)

		// Action
		res := rotate(t, e.tn.Admin, acct.ID)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Equal(t, "success", res.JSON200.RotationStatus)
		got := reveal(t, e.tn.Admin, acct.ID)
		require.Equal(t, acct.Username, got.Username)
		require.NotEqual(t, acct.Password, got.Password)
		require.NoError(t, e.target.Login(t, got.Username, got.Password), "the rotated password")
		require.Error(t, e.target.Login(t, acct.Username, acct.Password), "the password before rotation")
		recorded := rotation(t, e.tn.Admin, acct.ID).JSON200.Rotation
		require.Equal(t, "success", *recorded.RotationStatus)
		require.NotNil(t, recorded.LastRotatedAt)
		require.Nil(t, recorded.LastRotationError)
		heartbeat := health(t, e.tn.Admin, acct.ID).JSON200.Heartbeat
		require.Equal(t, api.GetPamAccountCredentialHealth200JSONResponseBodyHeartbeatStatus("healthy"), *heartbeat.Status)
		require.Equal(t, *recorded.LastRotatedAt, *heartbeat.LastHealthyAt)
	})

	t.Run("should bring the stored password back in line when a separate rotation account rotates a password changed out of band", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOnline(t)
		acct := e.account(t)
		mustSetRotationAccount(t, e.tn.Admin, acct.ID, e.superuserAccount(t))
		e.target.SetPassword(t, acct.Username, "changed_out_of_band")

		// Action
		res := rotate(t, e.tn.Admin, acct.ID)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		got := reveal(t, e.tn.Admin, acct.ID)
		require.NoError(t, e.target.Login(t, got.Username, got.Password), "the rotated password")
		require.Error(t, e.target.Login(t, acct.Username, "changed_out_of_band"), "the out-of-band password")
	})

	t.Run("should generate a password that meets the template's password requirements", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOnline(t, pam.WithSettings(map[string]any{"passwordRequirements": map[string]any{
			"length":         24,
			"required":       map[string]any{"digits": 4, "lowercase": 4, "uppercase": 4, "symbols": 4},
			"allowedSymbols": "-_",
		}}))
		username, _ := e.target.NewRole(t)
		e.target.SetPassword(t, username, compliantPassword)
		acct := e.rawAccount(t, e.folder, username, compliantPassword, e.target.Port)
		mustSetRotationAccount(t, e.tn.Admin, acct, acct)

		// Action
		mustRotate(t, e.tn.Admin, acct)

		// Assert
		got := reveal(t, e.tn.Admin, acct).Password
		require.Len(t, got, 24)
		var digits, lower, upper, symbols int
		for _, r := range got {
			switch {
			case unicode.IsDigit(r):
				digits++
			case unicode.IsLower(r):
				lower++
			case unicode.IsUpper(r):
				upper++
			default:
				require.Truef(t, strings.ContainsRune("-_", r), "symbol %q is not in the allowed set", r)
				symbols++
			}
		}
		require.GreaterOrEqual(t, digits, 4)
		require.GreaterOrEqual(t, lower, 4)
		require.GreaterOrEqual(t, upper, 4)
		require.GreaterOrEqual(t, symbols, 4)
		require.NoError(t, e.target.Login(t, username, got))
	})

	t.Run("should refuse with the database's reason, keep the stored password, and record failed when the password changed out of band", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOnline(t)
		acct := e.account(t)
		mustSetRotationAccount(t, e.tn.Admin, acct.ID, acct.ID)
		e.target.SetPassword(t, acct.Username, "changed_out_of_band")

		// Action
		res := rotate(t, e.tn.Admin, acct.ID)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		want := `Rotation failed: password authentication failed for user "` + acct.Username + `"`
		require.Equal(t, want, apierr.Message(res.Body))
		require.Equal(t, acct.Password, reveal(t, e.tn.Admin, acct.ID).Password)
		require.NoError(t, e.target.Login(t, acct.Username, "changed_out_of_band"), "the out-of-band password")
		got := rotation(t, e.tn.Admin, acct.ID).JSON200.Rotation
		require.Equal(t, "failed", *got.RotationStatus)
		require.Equal(t, strings.TrimPrefix(want, "Rotation failed: "), *got.LastRotationError)
		require.Nil(t, got.LastRotatedAt)
	})

	t.Run("should refuse and change nothing when no rotation account is configured", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)

		// Action
		res := rotate(t, e.tn.Admin, acct.ID)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "No rotation account is configured for this account", apierr.Message(res.Body))
		require.Equal(t, acct.Password, reveal(t, e.tn.Admin, acct.ID).Password)
		require.NoError(t, e.target.Login(t, acct.Username, acct.Password))
		require.Nil(t, rotation(t, e.tn.Admin, acct.ID).JSON200.Rotation.RotationStatus)
	})

	t.Run("should refuse and change nothing when the rotation account was cleared", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		mustSetRotationAccount(t, e.tn.Admin, acct.ID, acct.ID)
		require.Equal(t, http.StatusOK, setRotationAccount(t, e.tn.Admin, acct.ID, nil).StatusCode())

		// Action
		res := rotate(t, e.tn.Admin, acct.ID)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "No rotation account is configured for this account", apierr.Message(res.Body))
		require.NoError(t, e.target.Login(t, acct.Username, acct.Password))
	})

	t.Run("should refuse, keep the stored password, and record failed when the gateway is offline", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		mustSetRotationAccount(t, e.tn.Admin, acct.ID, acct.ID)

		// Action
		res := rotate(t, e.tn.Admin, acct.ID)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.True(t, strings.HasPrefix(apierr.Message(res.Body), "Rotation failed: "), apierr.Body(res.Body))
		require.Equal(t, acct.Password, reveal(t, e.tn.Admin, acct.ID).Password)
		require.NoError(t, e.target.Login(t, acct.Username, acct.Password))
		got := rotation(t, e.tn.Admin, acct.ID).JSON200.Rotation
		require.Equal(t, "failed", *got.RotationStatus)
		require.Nil(t, got.LastRotatedAt)
	})

	t.Run("should refuse and change nothing when the actor is a folder operator", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		mustSetRotationAccount(t, e.tn.Admin, acct.ID, acct.ID)
		operator := newFolderMember(t, e.tn, e.folder, api.AddPamFolderUserMemberJSONBodyRoleOperator)

		// Action
		res := rotate(t, operator, acct.ID)

		// Assert
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Equal(t, acct.Password, reveal(t, e.tn.Admin, acct.ID).Password)
		require.NoError(t, e.target.Login(t, acct.Username, acct.Password))
		require.Nil(t, rotation(t, e.tn.Admin, acct.ID).JSON200.Rotation.RotationStatus)
	})

	t.Run("should attempt the rotation and record its outcome when the actor is a folder admin", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		admin := newFolderMember(t, e.tn, e.folder, api.AddPamFolderUserMemberJSONBodyRoleAdmin)
		mustSetRotationAccount(t, admin, acct.ID, acct.ID)

		// Action
		res := rotate(t, admin, acct.ID)

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.True(t, strings.HasPrefix(apierr.Message(res.Body), "Rotation failed: "), apierr.Body(res.Body))
		require.Equal(t, "failed", *rotation(t, admin, acct.ID).JSON200.Rotation.RotationStatus)
	})

	t.Run("should say the gateway could not be reached when a rotation runs on an offline gateway", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		mustSetRotationAccount(t, e.tn.Admin, acct.ID, acct.ID)

		// Action
		res := rotate(t, e.tn.Admin, acct.ID)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Rotation failed: The gateway could not be reached", apierr.Message(res.Body))
	})
}

// An account's password is checked against its template's requirements when saved.
const compliantPassword = "ABCDEabcde12345-_-_xyzQRSTUVWXYZ0123456"

func TestPamRotation_Get(t *testing.T) {
	t.Parallel()

	t.Run("should report the template's rotation schedule and password requirements", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t, pam.WithSettings(map[string]any{
			"rotation": map[string]any{"enabled": true, "intervalSeconds": 86400},
			"passwordRequirements": map[string]any{
				"length":   32,
				"required": map[string]any{"digits": 2, "lowercase": 2, "uppercase": 2, "symbols": 0},
			},
		}))
		acct := e.rawAccount(t, e.folder, "r_unused", compliantPassword, e.target.Port)

		// Action
		res := rotation(t, e.tn.Admin, acct)

		// Assert
		got := res.JSON200.Rotation
		require.True(t, got.Enabled)
		require.EqualValues(t, 86400, *got.IntervalSeconds)
		require.NotNil(t, got.PasswordRequirements)
		require.EqualValues(t, 32, got.PasswordRequirements.Length)
		require.EqualValues(t, 2, got.PasswordRequirements.Required.Digits)
		require.False(t, got.IsReady)
		require.Nil(t, got.RotationStatus)
		require.Nil(t, got.LastRotatedAt)
	})

	t.Run("should hide the rotation account from a reader who cannot see it", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		rotator := pam.NewAccount(t, e.tn, e.target, pam.NewFolder(t, e.tn), e.tmpl)
		mustSetRotationAccount(t, e.tn.Admin, acct.ID, rotator.ID)
		reader := newFolderMember(t, e.tn, e.folder, api.AddPamFolderUserMemberJSONBodyRoleAuditor)

		// Action
		res := rotation(t, reader, acct.ID)

		// Assert
		got := res.JSON200.Rotation
		require.Nil(t, got.RotationAccountId)
		require.Nil(t, got.RotationAccountName)
		require.True(t, got.IsReady)
	})
}
