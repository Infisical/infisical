package access_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/stretchr/testify/require"
)

func TestPamAccess_KnownIssues(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should not find another organization's folder when its admin adds a folder member", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		est := newEstate(t, tn, false)

		// Action
		res, err := other.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), est.folder.ID, other.Admin.ID,
			api.AddPamFolderUserMemberJSONRequestBody{Role: "admin"})

		// Assert
		requireAPIError(t, res, err, http.StatusNotFound, "NotFound", fmt.Sprintf("Folder with ID '%s' not found", est.folder.ID))
		require.NotContains(t, folderUserIDs(t, tn, est.folder), other.Admin.ID)
	})
}
