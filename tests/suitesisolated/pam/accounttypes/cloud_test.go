package accounttypes_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/aws"
	"github.com/Infisical/infisical/tests/fakes/azure"
	"github.com/Infisical/infisical/tests/fakes/oauth"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// cloudEnv is a tenant, folder and template for an account type whose server is a fake.
type cloudEnv struct {
	tn     *harness.Tenant
	gw     pam.Gateway
	folder pam.Folder
	tmpl   pam.Template
	routes routes
}

func newCloudEnv(t *testing.T, h *harness.Stack, accountType string) *cloudEnv {
	t.Helper()
	tn := h.NewTenant(t)
	return newServiceEnv(t, tn, pam.NewOfflineGateway(t, tn), accountType)
}

func newServiceEnv(t *testing.T, tn *harness.Tenant, gw pam.Gateway, accountType string) *cloudEnv {
	t.Helper()
	return &cloudEnv{
		tn:     tn,
		gw:     gw,
		folder: pam.NewFolder(t, tn),
		tmpl:   pam.NewTemplate(t, tn, gw, pam.OfType(accountType), withoutOutputMasking),
		routes: routesByType[accountType],
	}
}

func (e *cloudEnv) create(t *testing.T, connection, credentials map[string]any) (uuid.UUID, int, []byte) {
	t.Helper()
	res, err := e.routes.create(t.Context(), e.tn.Admin.API, pam.JSONBody(t, map[string]any{
		"name": "account-" + id.Short(), "folderId": e.folder.ID, "templateId": e.tmpl.ID,
		"connectionDetails": connection, "credentials": credentials,
	}))
	require.NoError(t, err)
	var body struct {
		Account struct {
			ID uuid.UUID `json:"id"`
		} `json:"account"`
	}
	_ = json.Unmarshal(res.Base().Body, &body)
	return body.Account.ID, res.Base().StatusCode(), res.Base().Body
}

func (e *cloudEnv) accountIDs(t *testing.T) []uuid.UUID {
	t.Helper()
	return (&env{tn: e.tn, folder: e.folder}).accountIDs(t)
}

func (e *cloudEnv) healthStatus(t *testing.T, accountID uuid.UUID) string {
	t.Helper()
	return (&env{tn: e.tn}).checkHealth(t, accountID).JSON200.HeartbeatStatus
}

// connectionDetails reads the account back, since an update answers without them.
func (e *cloudEnv) connectionDetails(t *testing.T, accountID uuid.UUID) string {
	t.Helper()
	res, err := e.tn.Admin.API.GetPamAccountWithResponse(t.Context(), accountID)
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, res)
	var body struct {
		Account struct {
			ConnectionDetails json.RawMessage `json:"connectionDetails"`
		} `json:"account"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &body))
	return string(body.Account.ConnectionDetails)
}

func requireRefusedConnectionTest(t *testing.T, e *cloudEnv, status int, body []byte, reason string) {
	t.Helper()
	require.Equalf(t, http.StatusBadRequest, status, "body: %s", apierr.Body(body))
	require.Contains(t, apierr.Message(body), reason)
	require.Empty(t, e.accountIDs(t))
}

// awsRole seeds a role in a customer account that trusts the instance's credential with the external ID.
// Extra actions, such as sts:TagSession, are allowed beside sts:AssumeRole.
func awsRole(t *testing.T, tn *harness.Tenant, externalID string, extraActions ...string) string {
	t.Helper()
	customer := "AKIA" + strings.ToUpper(id.Short()+id.Short())
	cp := aws.Open(t, fixture.FakenetAdmin(t, tn), customer)
	name := "pam-" + id.Short()
	cp.Seed(t, aws.SeedRole(customer, name, aws.TrustPolicy(aws.AccountID(pamAWSKey), externalID, extraActions...)))
	return aws.RoleArn(customer, name)
}

// newDirectAwsEnv is an AWS IAM template with no gateway, so a CLI session gets the role's credentials directly.
func newDirectAwsEnv(t *testing.T, h *harness.Stack) *cloudEnv {
	t.Helper()
	tn := h.NewTenant(t)
	name := "template-" + id.Short()
	res, err := tn.Admin.API.CreatePamAccountTemplateWithBodyWithResponse(t.Context(), "application/json",
		pam.JSONBody(t, map[string]any{"name": name, "type": "aws-iam", "policies": map[string]any{}}))
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "creating a template returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return &cloudEnv{
		tn:     tn,
		folder: pam.NewFolder(t, tn),
		tmpl:   pam.Template{ID: res.JSON200.Template.Id, Name: name},
		routes: routesByType["aws-iam"],
	}
}

// launchAwsSession opens a CLI session on the account and returns its ID.
func launchAwsSession(t *testing.T, e *cloudEnv, body []byte) string {
	t.Helper()
	var created struct {
		Account struct {
			Name string `json:"name"`
		} `json:"account"`
	}
	require.NoError(t, json.Unmarshal(body, &created))
	res, err := e.tn.Admin.API.PamAccountAccessWithBodyWithResponse(t.Context(), "application/json",
		pam.JSONBody(t, map[string]any{"path": e.folder.Name + "/" + created.Account.Name}))
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, res)
	return res.JSON200.SessionId
}

// pamSTS watches the role assumptions the instance's PAM credential makes.
func pamSTS(t *testing.T, tn *harness.Tenant) *fakenet.Events {
	t.Helper()
	admin := fixture.FakenetAdmin(t, tn)
	fakenet.Track(t, admin, aws.STS.Host(), pamAWSKey)
	return fakenet.OpenEvents(admin, aws.STS.Host(), pamAWSKey)
}

func TestPamAccountTypes_AwsIam(t *testing.T) {
	h := harness.From(t)

	t.Run("should save an account whose role trusts Infisical with the organization's external ID and report it healthy", func(t *testing.T) {
		// Setup
		e := newCloudEnv(t, h, "aws-iam")
		roleArn := awsRole(t, e.tn, e.tn.OrgID.String())

		// Action
		accountID, status, body := e.create(t, map[string]any{"roleArn": roleArn}, map[string]any{})

		// Assert
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		require.Equal(t, "healthy", e.healthStatus(t, accountID))
	})

	t.Run("should give AWS's refusal when the role expects another external ID", func(t *testing.T) {
		// Setup
		e := newCloudEnv(t, h, "aws-iam")
		roleArn := awsRole(t, e.tn, uuid.NewString())

		// Action
		_, status, body := e.create(t, map[string]any{"roleArn": roleArn}, map[string]any{})

		// Assert
		requireRefusedConnectionTest(t, e, status, body, "is not authorized to perform: sts:AssumeRole on resource: "+roleArn)
	})

	t.Run("should set the person as the source identity and tag the AWS session with the session that opened it", func(t *testing.T) {
		// Setup
		e := newDirectAwsEnv(t, h)
		roleArn := awsRole(t, e.tn, e.tn.OrgID.String(), "sts:SetSourceIdentity", "sts:TagSession")
		_, status, body := e.create(t, map[string]any{"roleArn": roleArn, "sessionAttribution": true}, map[string]any{})
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		sts := pamSTS(t, e.tn)

		// Action
		sessionID := launchAwsSession(t, e, body)

		// Assert
		require.Equal(t, e.tn.Admin.Email, pam.GetSession(t, e.tn.Admin.API, uuid.MustParse(sessionID)).ActorEmail)
		sts.ExpectEvent(t, func(a aws.RoleAssumed) bool {
			return a.RoleArn == roleArn && a.SourceIdentity == e.tn.Admin.Email &&
				a.Tags["InfisicalSessionId"] == sessionID &&
				a.Tags["InfisicalActorType"] == "user" &&
				a.Tags["InfisicalActorId"] == e.tn.Admin.ID.String()
		})
	})

	t.Run("should send no source identity or tags when the account does not identify the person", func(t *testing.T) {
		// Setup
		e := newDirectAwsEnv(t, h)
		roleArn := awsRole(t, e.tn, e.tn.OrgID.String())
		_, status, body := e.create(t, map[string]any{"roleArn": roleArn}, map[string]any{})
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		sts := pamSTS(t, e.tn)

		// Action
		launchAwsSession(t, e, body)

		// Assert
		sts.ExpectEvent(t, func(a aws.RoleAssumed) bool {
			return a.RoleArn == roleArn && a.RoleSessionName == e.tn.Admin.Email && a.SourceIdentity == "" && len(a.Tags) == 0
		})
	})

	t.Run("should refuse an account that identifies the person when the role does not allow a source identity and tags", func(t *testing.T) {
		// Setup
		e := newCloudEnv(t, h, "aws-iam")
		roleArn := awsRole(t, e.tn, e.tn.OrgID.String())

		// Action
		_, status, body := e.create(t, map[string]any{"roleArn": roleArn, "sessionAttribution": true}, map[string]any{})

		// Assert
		requireRefusedConnectionTest(t, e, status, body, "must also allow the sts:SetSourceIdentity and sts:TagSession actions")
	})

	t.Run("should update the role and delete the account through its type's routes", func(t *testing.T) {
		// Setup
		e := newCloudEnv(t, h, "aws-iam")
		accountID, status, body := e.create(t, map[string]any{"roleArn": awsRole(t, e.tn, e.tn.OrgID.String())}, map[string]any{})
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		other := awsRole(t, e.tn, e.tn.OrgID.String())

		// Action
		updated, err := e.routes.update(t.Context(), e.tn.Admin.API, accountID,
			pam.JSONBody(t, map[string]any{"connectionDetails": map[string]any{"roleArn": other}}))
		require.NoError(t, err)
		afterUpdate := e.connectionDetails(t, accountID)
		deleted, err := e.routes.del(t.Context(), e.tn.Admin.API, accountID)
		require.NoError(t, err)

		// Assert
		pam.RequireStatus(t, http.StatusOK, updated)
		require.Contains(t, afterUpdate, other)
		pam.RequireStatus(t, http.StatusOK, deleted)
		require.Empty(t, e.accountIDs(t))
	})
}

func TestPamAccountTypes_AzureCli(t *testing.T) {
	h := harness.From(t)

	t.Run("should save an account whose client secret signs in to the tenant and report it healthy", func(t *testing.T) {
		// Setup
		e := newCloudEnv(t, h, "azure-cli")
		tenantID, clientID, secret := uuid.NewString(), uuid.NewString(), "secret-"+id.Nonce()
		azure.Open(t, fixture.FakenetAdmin(t, e.tn), tenantID).RegisterSecret(t, clientID, secret)

		// Action
		accountID, status, body := e.create(t, map[string]any{"tenantId": tenantID},
			map[string]any{"clientId": clientID, "clientSecret": secret})

		// Assert
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		require.Equal(t, "healthy", e.healthStatus(t, accountID))
	})

	t.Run("should give Entra's refusal when the client secret is wrong", func(t *testing.T) {
		// Setup
		e := newCloudEnv(t, h, "azure-cli")
		tenantID, clientID := uuid.NewString(), uuid.NewString()
		azure.Open(t, fixture.FakenetAdmin(t, e.tn), tenantID).RegisterSecret(t, clientID, "secret-"+id.Nonce())

		// Action
		_, status, body := e.create(t, map[string]any{"tenantId": tenantID},
			map[string]any{"clientId": clientID, "clientSecret": "wrong-" + id.Nonce()})

		// Assert
		requireRefusedConnectionTest(t, e, status, body, "AADSTS7000215")
	})

	t.Run("should update the secret and delete the account through its type's routes", func(t *testing.T) {
		// Setup
		e := newCloudEnv(t, h, "azure-cli")
		tenantID, clientID := uuid.NewString(), uuid.NewString()
		tenant := azure.Open(t, fixture.FakenetAdmin(t, e.tn), tenantID)
		first, second := newPassword(), newPassword()
		tenant.RegisterSecret(t, clientID, first)
		accountID, status, body := e.create(t, map[string]any{"tenantId": tenantID},
			map[string]any{"clientId": clientID, "clientSecret": first})
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		tenant.RegisterSecret(t, clientID, second)

		// Action
		updated, err := e.routes.update(t.Context(), e.tn.Admin.API, accountID,
			pam.JSONBody(t, map[string]any{"credentials": map[string]any{"clientId": clientID, "clientSecret": second}}))
		require.NoError(t, err)
		healthAfterUpdate := e.healthStatus(t, accountID)
		deleted, err := e.routes.del(t.Context(), e.tn.Admin.API, accountID)
		require.NoError(t, err)

		// Assert
		pam.RequireStatus(t, http.StatusOK, updated)
		require.Equal(t, "healthy", healthAfterUpdate)
		pam.RequireStatus(t, http.StatusOK, deleted)
		require.Empty(t, e.accountIDs(t))
	})
}

// impersonable is a service account email Infisical's instance account may impersonate for the organization.
func impersonable(tn *harness.Tenant) string {
	suffix := strings.Join(strings.Split(tn.OrgID.String(), "-")[:2], "-")
	return "pam-" + suffix + "@project-" + id.Short() + ".iam.gserviceaccount.com"
}

func impersonations(t *testing.T, tn *harness.Tenant, email string) *fakenet.Scope[oauth.Impersonation] {
	t.Helper()
	return fakenet.Open[oauth.Impersonation](t, fixture.FakenetAdmin(t, tn), oauth.GCPIAMCredentials.Host(), email)
}

func TestPamAccountTypes_GcpServiceAccount(t *testing.T) {
	h := harness.From(t)
	impersonation := map[string]any{"authMethod": "impersonation"}

	t.Run("should save an account Infisical impersonates and report it healthy", func(t *testing.T) {
		// Setup
		e := newCloudEnv(t, h, "gcp-service-account")
		email := impersonable(e.tn)
		iam := impersonations(t, e.tn, email)

		// Action
		accountID, status, body := e.create(t, map[string]any{"serviceAccountEmail": email}, impersonation)

		// Assert
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		require.Equal(t, "healthy", e.healthStatus(t, accountID))
		require.GreaterOrEqual(t, iam.State(t).Issued, 2, "a token minted for the create test and the health check")
	})

	t.Run("should refuse a service account whose ID does not carry the organization's suffix", func(t *testing.T) {
		// Setup
		e := newCloudEnv(t, h, "gcp-service-account")
		email := "pam-other@project-" + id.Short() + ".iam.gserviceaccount.com"
		iam := impersonations(t, e.tn, email)

		// Action
		_, status, body := e.create(t, map[string]any{"serviceAccountEmail": email}, impersonation)

		// Assert
		requireRefusedConnectionTest(t, e, status, body, "can't be impersonated because its ID doesn't end with")
		require.Zero(t, iam.State(t).Issued)
	})

	t.Run("should update the service account and delete the account through its type's routes", func(t *testing.T) {
		// Setup
		e := newCloudEnv(t, h, "gcp-service-account")
		accountID, status, body := e.create(t, map[string]any{"serviceAccountEmail": impersonable(e.tn)}, impersonation)
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		other := impersonable(e.tn)

		// Action
		updated, err := e.routes.update(t.Context(), e.tn.Admin.API, accountID,
			pam.JSONBody(t, map[string]any{"connectionDetails": map[string]any{"serviceAccountEmail": other}}))
		require.NoError(t, err)
		afterUpdate := e.connectionDetails(t, accountID)
		deleted, err := e.routes.del(t.Context(), e.tn.Admin.API, accountID)
		require.NoError(t, err)

		// Assert
		pam.RequireStatus(t, http.StatusOK, updated)
		require.Contains(t, afterUpdate, other)
		pam.RequireStatus(t, http.StatusOK, deleted)
		require.Empty(t, e.accountIDs(t))
	})
}
