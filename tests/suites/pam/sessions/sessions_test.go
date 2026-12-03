package sessions_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamSession_List(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list a session to its folder's auditor and hide it from an auditor of another folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct, elsewhere := pam.NewPostgresAccount(t, tn, gw.Gateway), pam.NewPostgresAccount(t, tn, gw.Gateway)
		sessionID := startSession(t, tn.Admin.API, acct)
		auditor := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleAuditor)
		stranger := pam.NewFolderUser(t, tn, elsewhere.Folder, api.AddPamFolderUserMemberJSONBodyRoleAuditor)

		// Action
		seen, hidden := listSessionIDs(t, auditor.API, nil), listSessionIDs(t, stranger.API, nil)

		// Assert
		require.Equal(t, []uuid.UUID{sessionID}, seen)
		require.Empty(t, hidden)
	})

	t.Run("should page through every session once, with the total on each page", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := pam.NewPostgresAccount(t, tn, pam.NewConnectedGateway(t, tn).Gateway)
		started := []uuid.UUID{startSession(t, tn.Admin.API, acct), startSession(t, tn.Admin.API, acct), startSession(t, tn.Admin.API, acct)}
		page := func(offset float32) ([]uuid.UUID, float32) {
			res, err := tn.Admin.API.ListPamSessionsWithResponse(t.Context(), &api.ListPamSessionsParams{Offset: &offset, Limit: new(float32(2))})
			require.NoError(t, err)
			pam.RequireStatus(t, http.StatusOK, res)
			ids := []uuid.UUID{}
			for _, s := range res.JSON200.Sessions {
				ids = append(ids, s.Id)
			}
			return ids, res.JSON200.TotalCount
		}

		// Action
		first, firstTotal := page(0)
		second, secondTotal := page(2)

		// Assert
		require.Len(t, first, 2)
		require.Len(t, second, 1)
		require.ElementsMatch(t, started, append(first, second...))
		require.EqualValues(t, 3, firstTotal)
		require.EqualValues(t, 3, secondTotal)
	})

	t.Run("should list only the sessions in the asked status", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw.Gateway)
		live, ended := startSession(t, tn.Admin.API, acct), startSession(t, tn.Admin.API, acct)
		terminate(t, tn.Admin.API, ended)
		status := api.ListPamSessionsParamsStatusTerminated

		// Action
		ids := listSessionIDs(t, tn.Admin.API, &api.ListPamSessionsParams{Status: &status})

		// Assert
		require.Equal(t, []uuid.UUID{ended}, ids)
		require.NotContains(t, ids, live)
	})

	t.Run("should find a session by its account name", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct, other := pam.NewPostgresAccount(t, tn, gw.Gateway), pam.NewPostgresAccount(t, tn, gw.Gateway)
		wanted := startSession(t, tn.Admin.API, acct)
		startSession(t, tn.Admin.API, other)

		// Action
		ids := listSessionIDs(t, tn.Admin.API, &api.ListPamSessionsParams{Search: &acct.Name})

		// Assert
		require.Equal(t, []uuid.UUID{wanted}, ids)
	})
}

func TestPamSession_Get(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should return the session with its account, folder, actor and gateway to the folder's auditor", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw.Gateway)
		sessionID := startSession(t, tn.Admin.API, acct)
		auditor := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleAuditor)

		// Action
		s := pam.GetSession(t, auditor.API, sessionID)

		// Assert
		require.Equal(t, sessionID, s.ID)
		require.Equal(t, acct.Name, s.AccountName)
		require.Equal(t, acct.Folder.Name, *s.FolderName)
		require.Equal(t, tn.Admin.Email, s.ActorEmail)
		require.Equal(t, gw.ID, *s.GatewayID)
	})

	t.Run("should answer 404 for a session that does not exist", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.GetPamSessionWithResponse(t.Context(), uuid.New())

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusNotFound, res)
		require.Equal(t, "Session not found", apierr.Message(res.Body))
	})

	t.Run("should refuse with 403 the folder's connector, who may launch sessions but not view them", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw.Gateway)
		connector := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)
		sessionID := startSession(t, connector.API, acct)

		// Action
		res, err := connector.API.GetPamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
	})
}

func terminate(t *testing.T, c *api.ClientWithResponses, sessionID uuid.UUID) {
	t.Helper()
	res, err := c.TerminatePamSessionWithResponse(t.Context(), sessionID)
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, res)
}

func TestPamSession_Terminate(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should mark an active session terminated with an end time", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, pam.NewPostgresAccount(t, tn, gw.Gateway))

		// Action
		res, err := tn.Admin.API.TerminatePamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, "terminated", res.JSON200.Session.Status)
		s := pam.GetSession(t, tn.Admin.API, sessionID)
		require.Equal(t, "terminated", s.Status)
		require.NotNil(t, s.EndedAt)
	})

	t.Run("should let the folder's admin terminate a session another user launched", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw.Gateway)
		sessionID := startSession(t, tn.Admin.API, acct)
		folderAdmin := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleAdmin)

		// Action
		res, err := folderAdmin.API.TerminatePamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, "terminated", sessionStatus(t, tn, sessionID))
	})

	t.Run("should refuse with 403 and leave the session active for the folder's auditor", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw.Gateway)
		sessionID := startSession(t, tn.Admin.API, acct)
		auditor := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleAuditor)

		// Action
		res, err := auditor.API.TerminatePamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
		require.Equal(t, "active", sessionStatus(t, tn, sessionID))
	})

	t.Run("should refuse with 403 and leave the session active for the connector who launched it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw.Gateway)
		connector := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)
		sessionID := startSession(t, connector.API, acct)

		// Action
		res, err := connector.API.TerminatePamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
		require.Equal(t, "active", sessionStatus(t, tn, sessionID))
	})

	t.Run("should refuse with 400 to terminate a session twice and keep its first end time", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, pam.NewPostgresAccount(t, tn, gw.Gateway))
		terminate(t, tn.Admin.API, sessionID)
		endedAt := pam.GetSession(t, tn.Admin.API, sessionID).EndedAt

		// Action
		res, err := tn.Admin.API.TerminatePamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusBadRequest, res)
		require.Equal(t, "Session is not active", apierr.Message(res.Body))
		require.Equal(t, endedAt, pam.GetSession(t, tn.Admin.API, sessionID).EndedAt)
	})

	t.Run("should answer 404 for a session that does not exist", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.TerminatePamSessionWithResponse(t.Context(), uuid.New())

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusNotFound, res)
		require.Equal(t, "Session not found", apierr.Message(res.Body))
	})
}

func TestPamSession_End(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse with 400 and leave the session active when its user ends a session that runs through a gateway", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, pam.NewPostgresAccount(t, tn, gw.Gateway))

		// Action
		res, err := tn.Admin.API.EndPamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusBadRequest, res)
		require.Equal(t, "Session '"+sessionID.String()+"' runs through a gateway, so it ends when you close it in the CLI",
			apierr.Message(res.Body))
		require.Equal(t, "active", sessionStatus(t, tn, sessionID))
	})

	t.Run("should answer 404 and leave the session active when a user ends someone else's session", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw.Gateway)
		sessionID := startSession(t, tn.Admin.API, acct)
		folderAdmin := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleAdmin)

		// Action
		res, err := folderAdmin.API.EndPamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusNotFound, res)
		require.Equal(t, "Session '"+sessionID.String()+"' not found", apierr.Message(res.Body))
		require.Equal(t, "active", sessionStatus(t, tn, sessionID))
	})

	t.Run("should end an active session when its gateway ends it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, pam.NewPostgresAccount(t, tn, gw.Gateway))

		// Action
		res, err := gw.API.EndPamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		s := pam.GetSession(t, tn.Admin.API, sessionID)
		require.Equal(t, "ended", s.Status)
		require.NotNil(t, s.EndedAt)
	})

	t.Run("should keep a terminated session terminated when its gateway ends it afterwards", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, pam.NewPostgresAccount(t, tn, gw.Gateway))
		terminate(t, tn.Admin.API, sessionID)
		endedAt := pam.GetSession(t, tn.Admin.API, sessionID).EndedAt

		// Action
		res, err := gw.API.EndPamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		s := pam.GetSession(t, tn.Admin.API, sessionID)
		require.Equal(t, "terminated", s.Status)
		require.Equal(t, endedAt, s.EndedAt)
	})

	t.Run("should answer 404 and leave the session active when another gateway of the organization ends it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw, other := pam.NewConnectedGateway(t, tn), pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, pam.NewPostgresAccount(t, tn, gw.Gateway))

		// Action
		res, err := other.API.EndPamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusNotFound, res)
		require.Equal(t, "Session not found", apierr.Message(res.Body))
		require.Equal(t, "active", sessionStatus(t, tn, sessionID))
	})
}
