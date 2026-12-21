package imports_test

import (
	"encoding/json"
	"net/http"
	"sort"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const heldByChangePolicy = `A pinned import whose folder is under a secret change policy keeps serving the versions
	it pins. The job that reconciles pins opens a change request with the difference instead,
	so the test waits for that request before it reads the destination.`

const waitingForApproval = "The source has newer secret versions waiting for approval in a secret change request. " +
	"The import keeps serving its current versions until the request is merged."

var devRoot = secretmanager.Location{Env: "dev", Path: "/"}

// pinChange is one line of an import's change request as the request API lists it: the
// value the import would serve, and the one it serves now.
type pinChange struct {
	Op     string
	Key    string
	Value  string
	Pinned string
}

type pinRequest struct {
	ID        uuid.UUID
	ImportID  string
	Env       string
	Path      string
	Status    string
	HasMerged bool
	Changes   []pinChange
}

func openImportRequests(t *testing.T, proj *fixture.Project, importID string) []uuid.UUID {
	t.Helper()
	res, err := proj.Tenant().Admin.API.ListSecretApprovalRequestsWithResponse(t.Context(), &api.ListSecretApprovalRequestsParams{
		ProjectId: proj.ID, Status: new(api.ListSecretApprovalRequestsParamsStatusOpen),
	})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing requests returned %d: %s", res.StatusCode(), apierr.Body(res.Body))

	ids := []uuid.UUID{}
	for _, approval := range res.JSON200.Approvals {
		if approval.SecretImportId != nil && approval.SecretImportId.String() == importID {
			ids = append(ids, approval.Id)
		}
	}
	return ids
}

// waitImportRequest waits until the import has exactly one open request that is not
// replaced, and returns it. Pass the request a change is expected to supersede.
func waitImportRequest(t *testing.T, proj *fixture.Project, importID string, replaced ...uuid.UUID) uuid.UUID {
	t.Helper()
	var open []uuid.UUID
	wait.Until(t, "the import to have one new open change request", func() bool {
		open = openImportRequests(t, proj, importID)
		if len(open) != 1 {
			return false
		}
		for _, old := range replaced {
			if open[0] == old {
				return false
			}
		}
		return true
	}, replicationBudget)
	return open[0]
}

func waitNoImportRequest(t *testing.T, proj *fixture.Project, importID string) {
	t.Helper()
	wait.Until(t, "the import to have no open change request", func() bool {
		return len(openImportRequests(t, proj, importID)) == 0
	}, replicationBudget)
}

func getImportRequest(t *testing.T, proj *fixture.Project, id uuid.UUID) pinRequest {
	t.Helper()
	res, err := proj.Tenant().Admin.API.GetSecretApprovalRequestWithResponse(t.Context(), id)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading request %s returned %d: %s", id, res.StatusCode(), apierr.Body(res.Body))

	approval := res.JSON200.Approval
	req := pinRequest{ID: approval.Id, Env: approval.Environment, Path: approval.SecretPath, Changes: []pinChange{}}
	if approval.SecretImportId != nil {
		req.ImportID = approval.SecretImportId.String()
	}
	if approval.Status != nil {
		req.Status = *approval.Status
	}
	if approval.HasMerged != nil {
		req.HasMerged = *approval.HasMerged
	}
	for _, commit := range approval.Commits {
		line := pinChange{Op: commit.Op, Key: commit.SecretKey}
		if commit.SecretValue != nil {
			line.Value = *commit.SecretValue
		}
		if commit.SecretVersion != nil && commit.SecretVersion.SecretValue != nil {
			line.Pinned = *commit.SecretVersion.SecretValue
		}
		req.Changes = append(req.Changes, line)
	}
	sort.Slice(req.Changes, func(i, j int) bool { return req.Changes[i].Key < req.Changes[j].Key })
	return req
}

func openRequestOn(importID, env string, id uuid.UUID, changes ...pinChange) pinRequest {
	return pinRequest{ID: id, ImportID: importID, Env: env, Path: "/", Status: "open", Changes: changes}
}

func importStatus(t *testing.T, proj *fixture.Project, env, importID string) importRow {
	t.Helper()
	for _, row := range listImports(t, proj, env, "/") {
		if row.ID == importID {
			return row
		}
	}
	require.Failf(t, "import not found", "%s:/ has no import %s", env, importID)
	return importRow{}
}

func served(t *testing.T, proj *fixture.Project, env string) map[string][]string {
	t.Helper()
	return importedValues(importedSecrets(t, proj.Tenant().Admin, proj, env, "/"))
}

// heldImport is a project whose dev:/ pins staging:/ and is under a change policy the
// tenant's admin approves.
type heldImport struct {
	tn       *harness.Tenant
	proj     *fixture.Project
	importID string
}

// newHeldImport seeds staging:/ with name and value pairs before dev:/ pins it, so the
// import starts in step with its source.
func newHeldImport(t *testing.T, seed ...string) heldImport {
	t.Helper()
	tn := harness.From(t).NewTenant(t)
	proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
	for i := 0; i+1 < len(seed); i += 2 {
		secretmanager.CreateSecret(t, proj, "staging", seed[i], seed[i+1])
	}
	importID := createPinnedImport(t, proj, "dev", stagingRoot)
	secretmanager.CreateApprovalPolicy(t, proj, devRoot, tn.Admin)
	return heldImport{tn: tn, proj: proj, importID: importID}
}

// chain is a project whose staging:/ pins prod:/ and whose dev:/ pins staging:/, with a
// change policy on each of the named environments.
type chain struct {
	tn            *harness.Tenant
	proj          *fixture.Project
	stagingImport string
	devImport     string
}

func newChain(t *testing.T, protected []string, seed ...string) chain {
	t.Helper()
	tn := harness.From(t).NewTenant(t)
	proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
	for i := 0; i+1 < len(seed); i += 2 {
		secretmanager.CreateSecret(t, proj, "prod", seed[i], seed[i+1])
	}
	c := chain{tn: tn, proj: proj}
	c.stagingImport = createPinnedImport(t, proj, "staging", prodRoot)
	c.devImport = createPinnedImport(t, proj, "dev", stagingRoot)
	for _, env := range protected {
		secretmanager.CreateApprovalPolicy(t, proj, secretmanager.Location{Env: env, Path: "/"}, tn.Admin)
	}
	return c
}

// heldSecretRequest creates a secret in a folder under a policy and returns the change
// request the write was turned into.
func heldSecretRequest(t *testing.T, proj *fixture.Project, env, name, value string) uuid.UUID {
	t.Helper()
	res, err := proj.Tenant().Admin.API.CreateSecretV4WithResponse(t.Context(), name, api.CreateSecretV4JSONRequestBody{
		ProjectId: proj.ID, Environment: env, SecretValue: value,
	})
	require.NoError(t, err)
	var reply struct {
		Approval *struct {
			ID uuid.UUID `json:"id"`
		} `json:"approval"`
	}
	require.NoErrorf(t, json.Unmarshal(res.Body, &reply), "reading the write's reply: %s", res.Body)
	require.NotNilf(t, reply.Approval, "write was applied, not held: %s", res.Body)
	return reply.Approval.ID
}

func TestPinnedImport_ChangeRequest(t *testing.T) {
	t.Parallel()

	t.Run("should leave a new pinned import unsuccessful until its change request is opened", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, heldByChangePolicy)

		// Setup
		tn := harness.From(t).NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "staging", "KEY", "value")
		secretmanager.CreateApprovalPolicy(t, proj, devRoot, tn.Admin)

		// Action
		res := pinInto(t, tn.Admin, proj, "dev", stagingRoot)

		// Assert
		require.NotNilf(t, res.JSON200, "pinning returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		importID := res.JSON200.SecretImport.Id.String()
		require.False(t, importStatus(t, proj, "dev", importID).ReplicationOK)
		require.Empty(t, served(t, proj, "dev"))
		id := waitImportRequest(t, proj, importID)
		require.Equal(t, openRequestOn(importID, "dev", id, pinChange{Op: "create", Key: "KEY", Value: "value"}),
			getImportRequest(t, proj, id))
		status := importStatus(t, proj, "dev", importID)
		require.Equal(t, []any{false, waitingForApproval}, []any{status.ReplicationOK, status.ReplicationStatus})
	})

	t.Run("should keep a secret created at the source out of the destination and open a request to add it", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, heldByChangePolicy)

		// Setup
		p := newHeldImport(t, "EXISTING", "existing-value")

		// Action
		secretmanager.CreateSecret(t, p.proj, "staging", "KEY", "value")

		// Assert
		id := waitImportRequest(t, p.proj, p.importID)
		require.Equal(t, openRequestOn(p.importID, "dev", id, pinChange{Op: "create", Key: "KEY", Value: "value"}),
			getImportRequest(t, p.proj, id))
		require.Equal(t, map[string][]string{"EXISTING": {"existing-value"}}, served(t, p.proj, "dev"))
		require.Equal(t, waitingForApproval, importStatus(t, p.proj, "dev", p.importID).ReplicationStatus)
	})

	t.Run("should keep serving the old value of a secret updated at the source and open a request showing both values", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, heldByChangePolicy)

		// Setup
		p := newHeldImport(t, "KEY", "before")

		// Action
		secretmanager.UpdateSecret(t, p.proj, "staging", "KEY", "after")

		// Assert
		id := waitImportRequest(t, p.proj, p.importID)
		require.Equal(t, openRequestOn(p.importID, "dev", id, pinChange{Op: "update", Key: "KEY", Value: "after", Pinned: "before"}),
			getImportRequest(t, p.proj, id))
		require.Equal(t, map[string][]string{"KEY": {"before"}}, served(t, p.proj, "dev"))
	})

	t.Run("should keep serving a secret deleted at the source and open a request to remove it", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, heldByChangePolicy)

		// Setup
		p := newHeldImport(t, "KEY", "value", "KEPT", "kept-value")

		// Action
		secretmanager.DeleteSecret(t, p.proj, "staging", "KEY")

		// Assert
		id := waitImportRequest(t, p.proj, p.importID)
		require.Equal(t, openRequestOn(p.importID, "dev", id, pinChange{Op: "delete", Key: "KEY", Pinned: "value"}),
			getImportRequest(t, p.proj, id))
		require.Equal(t, map[string][]string{"KEY": {"value"}, "KEPT": {"kept-value"}}, served(t, p.proj, "dev"))
	})

	t.Run("should serve the source's changes and clear the import's status once its request is merged", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newHeldImport(t, "KEY", "before", "GONE", "gone-value")
		secretmanager.UpdateSecret(t, p.proj, "staging", "KEY", "after")
		secretmanager.DeleteSecret(t, p.proj, "staging", "GONE")
		secretmanager.CreateSecret(t, p.proj, "staging", "NEW", "new-value")
		var id uuid.UUID
		wait.Until(t, "the request to carry all three changes", func() bool {
			id = waitImportRequest(t, p.proj, p.importID)
			return len(getImportRequest(t, p.proj, id).Changes) == 3
		}, replicationBudget)
		secretmanager.ApproveRequest(t, p.tn.Admin, id)

		// Action
		secretmanager.MergeRequest(t, p.tn.Admin, id)

		// Assert
		require.Equal(t, map[string][]string{"KEY": {"after"}, "NEW": {"new-value"}}, served(t, p.proj, "dev"))
		merged := getImportRequest(t, p.proj, id)
		require.Equal(t, []any{"close", true}, []any{merged.Status, merged.HasMerged})
		status := importStatus(t, p.proj, "dev", p.importID)
		require.Equal(t, []any{true, ""}, []any{status.ReplicationOK, status.ReplicationStatus})
	})
}

func TestPinnedImport_ChangeRequestSupersede(t *testing.T) {
	t.Parallel()

	t.Run("should replace the open request with one carrying every pending change when the source changes again", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newHeldImport(t, "BASE", "base-1")
		secretmanager.CreateSecret(t, p.proj, "staging", "NEW", "new-value")
		first := waitImportRequest(t, p.proj, p.importID)

		// Action
		secretmanager.UpdateSecret(t, p.proj, "staging", "BASE", "base-2")

		// Assert
		second := waitImportRequest(t, p.proj, p.importID, first)
		require.Equal(t, openRequestOn(p.importID, "dev", second,
			pinChange{Op: "update", Key: "BASE", Value: "base-2", Pinned: "base-1"},
			pinChange{Op: "create", Key: "NEW", Value: "new-value"}),
			getImportRequest(t, p.proj, second))
		replaced := getImportRequest(t, p.proj, first)
		require.Equal(t, []any{"close", false}, []any{replaced.Status, replaced.HasMerged})
	})

	t.Run("should close the open request and open no other when the pending change is undone at the source", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newHeldImport(t, "EXISTING", "existing-value")
		secretmanager.CreateSecret(t, p.proj, "staging", "KEY", "value")
		id := waitImportRequest(t, p.proj, p.importID)

		// Action
		secretmanager.DeleteSecret(t, p.proj, "staging", "KEY")

		// Assert
		waitNoImportRequest(t, p.proj, p.importID)
		undone := getImportRequest(t, p.proj, id)
		require.Equal(t, []any{"close", false}, []any{undone.Status, undone.HasMerged})
		require.Equal(t, map[string][]string{"EXISTING": {"existing-value"}}, served(t, p.proj, "dev"))
	})

	t.Run("should refuse to reopen a request that a newer one replaced and leave both as they were", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newHeldImport(t, "BASE", "base-1")
		secretmanager.CreateSecret(t, p.proj, "staging", "NEW", "new-value")
		first := waitImportRequest(t, p.proj, p.importID)
		secretmanager.UpdateSecret(t, p.proj, "staging", "BASE", "base-2")
		second := waitImportRequest(t, p.proj, p.importID, first)

		// Action
		res, err := p.tn.Admin.API.UpdateSecretApprovalRequestStatusWithResponse(t.Context(), first,
			api.UpdateSecretApprovalRequestStatusJSONRequestBody{Status: api.UpdateSecretApprovalRequestStatusJSONBodyStatusOpen})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Change requests that update a secret import cannot be reopened. A new request opens the next "+
			"time the import's source changes.", apierr.Message(res.Body))
		require.Equal(t, []uuid.UUID{second}, openImportRequests(t, p.proj, p.importID))
	})
}

func TestPinnedImport_ChangeRequestBypass(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should serve a source change at once and open no request when a machine identity the policy lets through makes it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		identity := proj.NewMachineIdentity(t, fixture.WithRoles("admin"))
		importID := createPinnedImport(t, proj, "dev", stagingRoot)
		policyLettingIdentitiesThrough(t, proj, devRoot)

		// Action
		secretmanager.CreateSecret(t, proj, "staging", "KEY", "value", secretmanager.As(identity))

		// Assert
		require.Equal(t, map[string][]string{"KEY": {"value"}}, served(t, proj, "dev"))
		require.Empty(t, openImportRequests(t, proj, importID))
	})
}

func policyLettingIdentitiesThrough(t *testing.T, proj *fixture.Project, at secretmanager.Location) {
	t.Helper()
	admin := proj.Tenant().Admin
	var approver api.CreateSecretApprovalPolicyJSONBody_Approvers_Item
	require.NoError(t, approver.FromCreateSecretApprovalPolicyJSONBodyApprovers1(api.CreateSecretApprovalPolicyJSONBodyApprovers1{
		Type: api.CreateSecretApprovalPolicyJSONBodyApprovers1TypeUser,
		Id:   new(admin.ID.String()),
	}))
	res, err := admin.API.CreateSecretApprovalPolicyWithResponse(t.Context(), api.CreateSecretApprovalPolicyJSONRequestBody{
		ProjectId:                  proj.ID,
		Name:                       new("identities-bypass"),
		Environment:                &at.Env,
		SecretPath:                 at.Path,
		Approvals:                  new(float32(1)),
		Approvers:                  []api.CreateSecretApprovalPolicyJSONBody_Approvers_Item{approver},
		BypassForMachineIdentities: new(true),
	})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "creating the policy returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
}

func TestPinnedImport_ChangeRequestLifecycle(t *testing.T) {
	t.Parallel()

	t.Run("should leave the project with no open request when an import with a pending request is deleted", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The request goes away with the import it belongs to, so it is no longer readable by
			its ID. What a reviewer depends on is that nothing is left waiting for them.`)

		// Setup
		p := newHeldImport(t)
		secretmanager.CreateSecret(t, p.proj, "staging", "KEY", "value")
		waitImportRequest(t, p.proj, p.importID)

		// Action
		res, err := p.tn.Admin.API.DeleteSecretImportWithResponse(t.Context(), p.importID,
			api.DeleteSecretImportJSONRequestBody{ProjectId: p.proj.ID, Environment: "dev"})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "deleting returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		open, err := p.tn.Admin.API.ListSecretApprovalRequestsWithResponse(t.Context(), &api.ListSecretApprovalRequestsParams{
			ProjectId: p.proj.ID, Status: new(api.ListSecretApprovalRequestsParamsStatusOpen),
		})
		require.NoError(t, err)
		require.NotNilf(t, open.JSON200, "listing requests returned %d: %s", open.StatusCode(), apierr.Body(open.Body))
		require.Empty(t, open.JSON200.Approvals)
	})

	t.Run("should close the import's open request and serve the new source once its own request is merged when the import is repointed", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newHeldImport(t)
		secretmanager.CreateSecret(t, p.proj, "prod", "OTHER", "prod-value")
		secretmanager.CreateSecret(t, p.proj, "staging", "KEY", "value")
		id := waitImportRequest(t, p.proj, p.importID)

		// Action
		res := repoint(t, p.tn.Admin, p.proj, "dev", p.importID, prodRoot)

		// Assert
		require.NotNilf(t, res.JSON200, "repointing returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		closed := getImportRequest(t, p.proj, id)
		require.Equal(t, []any{"close", false}, []any{closed.Status, closed.HasMerged})
		replacement := waitImportRequest(t, p.proj, p.importID, id)
		require.Equal(t, openRequestOn(p.importID, "dev", replacement, pinChange{Op: "create", Key: "OTHER", Value: "prod-value"}),
			getImportRequest(t, p.proj, replacement))
		require.Empty(t, served(t, p.proj, "dev"))
		secretmanager.ApproveRequest(t, p.tn.Admin, replacement)
		secretmanager.MergeRequest(t, p.tn.Admin, replacement)
		require.Equal(t, map[string][]string{"OTHER": {"prod-value"}}, served(t, p.proj, "dev"))
	})

	t.Run("should keep serving the source's secrets and open a request to remove them when the source folder is renamed", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The import still points at the old path, which no longer holds a folder, so every
			secret it pins is gone from its source. Under a policy that removal waits for approval too.`)

		// Setup
		tn := harness.From(t).NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		folderID := secretmanager.CreateFolder(t, proj, "staging", "/svc")
		secretmanager.CreateSecret(t, proj, "staging", "KEY", "value", secretmanager.WithPath("/svc"))
		importID := createPinnedImport(t, proj, "dev", secretmanager.Location{Env: "staging", Path: "/svc"})
		secretmanager.CreateApprovalPolicy(t, proj, devRoot, tn.Admin)

		// Action
		res := renameFolder(t, tn.Admin, proj, "staging", "/", folderID, "renamed")

		// Assert
		require.NotNilf(t, res.JSON200, "renaming returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		id := waitImportRequest(t, proj, importID)
		require.Equal(t, openRequestOn(importID, "dev", id, pinChange{Op: "delete", Key: "KEY", Pinned: "value"}),
			getImportRequest(t, proj, id))
		require.Equal(t, map[string][]string{"KEY": {"value"}}, served(t, proj, "dev"))
	})
}

func TestPinnedImport_ChainedChangeRequest(t *testing.T) {
	t.Parallel()

	t.Run("should keep a secret created at the top out of both folders below and open one request, on the protected middle folder", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, heldByChangePolicy)

		// Setup
		c := newChain(t, []string{"staging"})

		// Action
		secretmanager.CreateSecret(t, c.proj, "prod", "KEY", "value")

		// Assert
		id := waitImportRequest(t, c.proj, c.stagingImport)
		require.Equal(t, openRequestOn(c.stagingImport, "staging", id, pinChange{Op: "create", Key: "KEY", Value: "value"}),
			getImportRequest(t, c.proj, id))
		require.Equal(t, []map[string][]string{{}, {}}, []map[string][]string{served(t, c.proj, "staging"), served(t, c.proj, "dev")})
		require.Empty(t, openImportRequests(t, c.proj, c.devImport))
	})

	t.Run("should keep the old value in both folders below when a secret is updated at the top and the middle folder is protected", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `An update moves every pin of the secret in one statement, the import two steps down
			included. The folder below a protected one reads through it, so it must not get ahead of it.`)

		// Setup
		c := newChain(t, []string{"staging"}, "KEY", "before")

		// Action
		secretmanager.UpdateSecret(t, c.proj, "prod", "KEY", "after")

		// Assert
		waitImportRequest(t, c.proj, c.stagingImport)
		require.Equal(t, map[string][]string{"KEY": {"before"}}, served(t, c.proj, "staging"))
		require.Equal(t, map[string][]string{"KEY": {"before"}}, served(t, c.proj, "dev"))
	})

	t.Run("should keep serving a secret deleted at the top in both folders below when the middle folder is protected", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, heldByChangePolicy)

		// Setup
		c := newChain(t, []string{"staging"}, "KEY", "value")

		// Action
		secretmanager.DeleteSecret(t, c.proj, "prod", "KEY")

		// Assert
		waitImportRequest(t, c.proj, c.stagingImport)
		require.Equal(t, map[string][]string{"KEY": {"value"}}, served(t, c.proj, "staging"))
		require.Equal(t, map[string][]string{"KEY": {"value"}}, served(t, c.proj, "dev"))
	})

	t.Run("should carry the change to the folder below, with no request there, once the middle folder's request is merged", func(t *testing.T) {
		t.Parallel()

		// Setup
		c := newChain(t, []string{"staging"}, "KEY", "before")
		devRun := importRun(t, c.proj, "dev", "/", c.devImport)
		secretmanager.UpdateSecret(t, c.proj, "prod", "KEY", "after")
		id := waitImportRequest(t, c.proj, c.stagingImport)
		secretmanager.ApproveRequest(t, c.tn.Admin, id)

		// Action
		secretmanager.MergeRequest(t, c.tn.Admin, id)

		// Assert
		require.Equal(t, map[string][]string{"KEY": {"after"}}, served(t, c.proj, "staging"))
		waitReplicated(t, c.proj, "dev", "/", c.devImport, devRun)
		require.Equal(t, map[string][]string{"KEY": {"after"}}, served(t, c.proj, "dev"))
		require.Empty(t, openImportRequests(t, c.proj, c.devImport))
	})

	t.Run("should serve the change in the middle folder at once and hold it at the protected last folder", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, heldByChangePolicy)

		// Setup
		c := newChain(t, []string{"dev"}, "KEY", "before")

		// Action
		secretmanager.UpdateSecret(t, c.proj, "prod", "KEY", "after")

		// Assert
		require.Equal(t, map[string][]string{"KEY": {"after"}}, served(t, c.proj, "staging"))
		id := waitImportRequest(t, c.proj, c.devImport)
		require.Equal(t, openRequestOn(c.devImport, "dev", id, pinChange{Op: "update", Key: "KEY", Value: "after", Pinned: "before"}),
			getImportRequest(t, c.proj, id))
		require.Equal(t, map[string][]string{"KEY": {"before"}}, served(t, c.proj, "dev"))
	})

	t.Run("should serve a change made two folders up in the protected last folder once its request is merged", func(t *testing.T) {
		t.Parallel()

		// Setup
		c := newChain(t, []string{"dev"}, "KEY", "before")
		secretmanager.UpdateSecret(t, c.proj, "prod", "KEY", "after")
		id := waitImportRequest(t, c.proj, c.devImport)
		secretmanager.ApproveRequest(t, c.tn.Admin, id)

		// Action
		secretmanager.MergeRequest(t, c.tn.Admin, id)

		// Assert
		require.Equal(t, map[string][]string{"KEY": {"after"}}, served(t, c.proj, "dev"))
	})

	t.Run("should keep one open request on the protected last folder, carrying both changes, when the top changes twice", func(t *testing.T) {
		t.Parallel()

		// Setup
		c := newChain(t, []string{"dev"}, "BASE", "base-1")
		secretmanager.CreateSecret(t, c.proj, "prod", "NEW", "new-value")
		first := waitImportRequest(t, c.proj, c.devImport)

		// Action
		secretmanager.UpdateSecret(t, c.proj, "prod", "BASE", "base-2")

		// Assert
		second := waitImportRequest(t, c.proj, c.devImport, first)
		require.Equal(t, openRequestOn(c.devImport, "dev", second,
			pinChange{Op: "update", Key: "BASE", Value: "base-2", Pinned: "base-1"},
			pinChange{Op: "create", Key: "NEW", Value: "new-value"}),
			getImportRequest(t, c.proj, second))
		replaced := getImportRequest(t, c.proj, first)
		require.Equal(t, []any{"close", false}, []any{replaced.Status, replaced.HasMerged})
	})

	t.Run("should open a request on the first protected folder only when both folders below are protected", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, heldByChangePolicy)

		// Setup
		c := newChain(t, []string{"staging", "dev"})

		// Action
		secretmanager.CreateSecret(t, c.proj, "prod", "KEY", "value")

		// Assert
		waitImportRequest(t, c.proj, c.stagingImport)
		require.Empty(t, openImportRequests(t, c.proj, c.devImport))
		require.Equal(t, map[string][]string{}, served(t, c.proj, "dev"))
	})

	t.Run("should ask the next protected folder for its own approval after the first folder's request is merged", func(t *testing.T) {
		t.Parallel()

		// Setup
		c := newChain(t, []string{"staging", "dev"})
		secretmanager.CreateSecret(t, c.proj, "prod", "KEY", "value")
		stagingRequest := waitImportRequest(t, c.proj, c.stagingImport)
		secretmanager.ApproveRequest(t, c.tn.Admin, stagingRequest)

		// Action
		secretmanager.MergeRequest(t, c.tn.Admin, stagingRequest)

		// Assert
		devRequest := waitImportRequest(t, c.proj, c.devImport)
		require.Equal(t, openRequestOn(c.devImport, "dev", devRequest, pinChange{Op: "create", Key: "KEY", Value: "value"}),
			getImportRequest(t, c.proj, devRequest))
		require.Equal(t, map[string][]string{}, served(t, c.proj, "dev"))
		approveAndMerge(t, c.tn.Admin, devRequest)
		require.Equal(t, map[string][]string{"KEY": {"value"}}, served(t, c.proj, "dev"))
	})
}

func TestPinnedImport_SecretChangeRequestMerge(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	const mergeIsReconciled = `Merging a secret change request writes the folder's own secrets outside the secret write
		path that moves pins, so the imports reading that folder only hear about it from the reconcile job.`

	t.Run("should serve a secret in the folder below once the change request that creates it at the source is merged", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, mergeIsReconciled)

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		devImport := createPinnedImport(t, proj, "dev", stagingRoot)
		devRun := importRun(t, proj, "dev", "/", devImport)
		secretmanager.CreateApprovalPolicy(t, proj, stagingRoot, tn.Admin)
		id := heldSecretRequest(t, proj, "staging", "KEY", "value")
		secretmanager.ApproveRequest(t, tn.Admin, id)

		// Action
		secretmanager.MergeRequest(t, tn.Admin, id)

		// Assert
		waitReplicated(t, proj, "dev", "/", devImport, devRun)
		require.Equal(t, map[string][]string{"KEY": {"value"}}, served(t, proj, "dev"))
	})

	t.Run("should open a request on the protected folder below when the change request that creates a secret at the source is merged", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, mergeIsReconciled)

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		devImport := createPinnedImport(t, proj, "dev", stagingRoot)
		secretmanager.CreateApprovalPolicy(t, proj, stagingRoot, tn.Admin)
		secretmanager.CreateApprovalPolicy(t, proj, devRoot, tn.Admin)
		id := heldSecretRequest(t, proj, "staging", "KEY", "value")
		secretmanager.ApproveRequest(t, tn.Admin, id)

		// Action
		secretmanager.MergeRequest(t, tn.Admin, id)

		// Assert
		devRequest := waitImportRequest(t, proj, devImport)
		require.Equal(t, openRequestOn(devImport, "dev", devRequest, pinChange{Op: "create", Key: "KEY", Value: "value"}),
			getImportRequest(t, proj, devRequest))
		require.Equal(t, map[string][]string{}, served(t, proj, "dev"))
	})
}

func TestPinnedImport_ChangeRequestFanOut(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should serve a source change at once in the folder without a policy and hold it in the protected one", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, heldByChangePolicy)

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		devImport := createPinnedImport(t, proj, "dev", stagingRoot)
		createPinnedImport(t, proj, "prod", stagingRoot)
		secretmanager.CreateApprovalPolicy(t, proj, devRoot, tn.Admin)

		// Action
		secretmanager.CreateSecret(t, proj, "staging", "KEY", "value")

		// Assert
		require.Equal(t, map[string][]string{"KEY": {"value"}}, served(t, proj, "prod"))
		id := waitImportRequest(t, proj, devImport)
		require.Equal(t, openRequestOn(devImport, "dev", id, pinChange{Op: "create", Key: "KEY", Value: "value"}),
			getImportRequest(t, proj, id))
		require.Equal(t, map[string][]string{}, served(t, proj, "dev"))
	})
}
