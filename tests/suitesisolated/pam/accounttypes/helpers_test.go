package accounttypes_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const jsonType = "application/json"

// routes are an account type's own create, update and delete operations.
type routes struct {
	create func(context.Context, *api.ClientWithResponses, io.Reader) (api.Responder, error)
	update func(context.Context, *api.ClientWithResponses, uuid.UUID, io.Reader) (api.Responder, error)
	del    func(context.Context, *api.ClientWithResponses, uuid.UUID) (api.Responder, error)
}

var routesByType = map[string]routes{
	"mysql": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateMysqlPamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateMysqlPamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteMysqlPamAccountWithResponse(ctx, id)
		},
	},
	"cockroachdb": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateCockroachdbPamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateCockroachdbPamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteCockroachdbPamAccountWithResponse(ctx, id)
		},
	},
	"mongodb": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateMongodbPamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateMongodbPamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteMongodbPamAccountWithResponse(ctx, id)
		},
	},
	"redis": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateRedisPamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateRedisPamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteRedisPamAccountWithResponse(ctx, id)
		},
	},
	"clickhouse": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateClickhousePamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateClickhousePamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteClickhousePamAccountWithResponse(ctx, id)
		},
	},
	"ssh": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateSshPamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateSshPamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteSshPamAccountWithResponse(ctx, id)
		},
	},
	"mssql": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateMssqlPamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateMssqlPamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteMssqlPamAccountWithResponse(ctx, id)
		},
	},
	"oracledb": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateOracledbPamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateOracledbPamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteOracledbPamAccountWithResponse(ctx, id)
		},
	},
	"aws-iam": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateAwsIamPamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateAwsIamPamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteAwsIamPamAccountWithResponse(ctx, id)
		},
	},
	"azure-cli": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateAzureCliPamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateAzureCliPamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteAzureCliPamAccountWithResponse(ctx, id)
		},
	},
	"gcp-service-account": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateGcpServiceAccountPamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateGcpServiceAccountPamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteGcpServiceAccountPamAccountWithResponse(ctx, id)
		},
	},
	"kubernetes": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateKubernetesPamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateKubernetesPamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteKubernetesPamAccountWithResponse(ctx, id)
		},
	},
	"snowflake": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateSnowflakePamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateSnowflakePamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteSnowflakePamAccountWithResponse(ctx, id)
		},
	},
	"windows": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateWindowsPamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateWindowsPamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteWindowsPamAccountWithResponse(ctx, id)
		},
	},
	"windows-ad": {
		create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
			return c.CreateWindowsAdPamAccountWithBodyWithResponse(ctx, jsonType, b)
		},
		update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
			return c.UpdateWindowsAdPamAccountWithBodyWithResponse(ctx, id, jsonType, b)
		},
		del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
			return c.DeleteWindowsAdPamAccountWithResponse(ctx, id)
		},
	},
}

// The gateway bundled in the image does not advertise output masking.
var withoutOutputMasking = pam.WithPolicies(map[string]any{})

type env struct {
	tn      *harness.Tenant
	gateway pam.Gateway
	target  *pam.Target
	folder  pam.Folder
	tmpl    pam.Template
	routes  routes
}

func newEnv(t *testing.T, h *harness.Stack, kind pam.Kind) *env {
	t.Helper()
	tn := h.NewTenant(t)
	gw := pam.NewDirectGateway(t, tn)
	return &env{
		tn:      tn,
		gateway: gw.Gateway,
		target:  kind.Open(t, tn),
		folder:  pam.NewFolder(t, tn),
		tmpl:    pam.NewTemplate(t, tn, gw.Gateway, pam.OfType(kind.AccountType), withoutOutputMasking),
		routes:  routesByType[kind.AccountType],
	}
}

func (e *env) create(t *testing.T, user, password string) api.Responder {
	t.Helper()
	body := e.target.AccountBody(e.folder, e.tmpl, "account-"+id.Short(), user, password)
	res, err := e.routes.create(t.Context(), e.tn.Admin.API, jsonBody(t, body))
	require.NoError(t, err)
	return res
}

func (e *env) mustCreate(t *testing.T, user, password string) uuid.UUID {
	t.Helper()
	res := e.create(t, user, password)
	requireStatus(t, http.StatusOK, res)
	var body struct {
		Account struct {
			ID uuid.UUID `json:"id"`
		} `json:"account"`
	}
	require.NoError(t, json.Unmarshal(res.Base().Body, &body))
	return body.Account.ID
}

func (e *env) accountIDs(t *testing.T) []uuid.UUID {
	t.Helper()
	res, err := e.tn.Admin.API.ListPamAccountsWithResponse(t.Context(), &api.ListPamAccountsParams{FolderId: &e.folder.ID})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing accounts returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	ids := []uuid.UUID{}
	for _, a := range res.JSON200.Accounts {
		ids = append(ids, a.Id)
	}
	return ids
}

func (e *env) checkHealth(t *testing.T, accountID uuid.UUID) *api.CheckPamAccountCredentialHealthResponse {
	t.Helper()
	res, err := e.tn.Admin.API.CheckPamAccountCredentialHealthWithResponse(t.Context(), accountID)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
	return res
}

func (e *env) password(t *testing.T, accountID uuid.UUID) string {
	t.Helper()
	res, err := e.tn.Admin.API.GetPamAccountCredentialsWithResponse(t.Context(), accountID, api.GetPamAccountCredentialsJSONRequestBody{})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
	var body struct {
		Credentials struct {
			Password string `json:"password"`
		} `json:"credentials"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &body))
	return body.Credentials.Password
}

func newPassword() string { return "pw_" + id.Nonce() }

func jsonBody(t *testing.T, v any) *bytes.Reader {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}

func requireStatus(t *testing.T, want int, res api.Responder) {
	t.Helper()
	require.Equalf(t, want, res.Base().StatusCode(), "body: %s", apierr.Body(res.Base().Body))
}
