package service_test

import (
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/domain/pam/pamsession/service"
	"github.com/infisical/api/internal/platform/sshcert"
)

func (e *env) gatewaySession(t *testing.T, mod func(*models.Record)) (uuid.UUID, models.Record) {
	t.Helper()
	gw := uuid.New()
	s := e.put(func(r *models.Record) {
		r.GatewayID = &gw
		r.Status = models.StatusStarting
		if mod != nil {
			mod(r)
		}
	})
	return gw, s
}

func TestGatewayCredentialsMergeConnectionDetailsAndPolicyRules(t *testing.T) {
	e := newEnv(t)
	e.accounts.account.TemplatePolicies = map[string]any{
		"output-masking":    map[string]any{"presets": []any{"account-credentials"}, "patterns": "secret\n\n  token  "},
		"max-rows-returned": float64(100),
		"command-blocking":  "rm -rf",
	}
	e.accounts.account.TemplateSettings = map[string]any{"sessionLogMaskingBuiltInDetection": true}
	gw, s := e.gatewaySession(t, nil)
	e.gateways[gw] = &service.GatewayStatus{Name: "gw", Capabilities: map[string]any{"outputMasking": true, "maxRowsReturned": true}}

	fetched, err := e.svc.CredentialsForGateway(context.Background(), gw, uuid.New(), s.ID)
	if err != nil {
		t.Fatal(err)
	}
	if fetched.Credentials["host"] != "db.internal" || fetched.Credentials["username"] != "u" || fetched.Credentials["password"] != "p" {
		t.Fatalf("credentials %+v", fetched.Credentials)
	}
	rules, _ := fetched.PolicyRules.(map[string]any)
	if _, blocked := rules["command-blocking"]; blocked {
		t.Fatal("command blocking does not apply to postgres")
	}
	masking, _ := rules["output-masking"].(map[string]any)
	if masking["accountCredentials"] != true || len(masking["patterns"].([]string)) != 2 {
		t.Fatalf("masking %+v", masking)
	}
	if rows, _ := rules["max-rows-returned"].(map[string]any); rows["maxRows"] != int64(100) {
		t.Fatalf("rows %+v", rules)
	}
	if log, _ := rules["session-log-masking"].(map[string]any); log["builtInDetection"] != true {
		t.Fatalf("log masking %+v", rules)
	}
}

func TestGatewayCredentialsRefuseGatewayThatCannotEnforceResultPolicies(t *testing.T) {
	e := newEnv(t)
	e.accounts.account.TemplatePolicies = map[string]any{"max-rows-returned": float64(5)}
	gw, s := e.gatewaySession(t, nil)

	e.gateways[gw] = &service.GatewayStatus{Name: "old", Capabilities: map[string]any{}}
	_, err := e.svc.CredentialsForGateway(context.Background(), gw, uuid.New(), s.ID)
	assertErr(t, err, 400, "Gateway 'old' must be updated to the latest version before it can enforce this account's row limit")
	e.assertUnchanged(t, s)

	e.gateways[gw] = &service.GatewayStatus{Name: "new", NeverConnected: true}
	_, err = e.svc.CredentialsForGateway(context.Background(), gw, uuid.New(), s.ID)
	assertErr(t, err, 400, "Gateway 'new' has never connected to Infisical. Start the gateway and try again.")
	e.assertUnchanged(t, s)
}

func TestGatewayCredentialsRefuseAzureBlobOnOldGateway(t *testing.T) {
	e := newEnv(t)
	e.accounts.account.TemplateSettings = map[string]any{"recordingStorageBackend": "azure-blob"}
	gw, s := e.gatewaySession(t, nil)
	e.gateways[gw] = &service.GatewayStatus{Name: "gw", Capabilities: map[string]any{}}
	_, err := e.svc.CredentialsForGateway(context.Background(), gw, uuid.New(), s.ID)
	assertErr(t, err, 400, "Gateway 'gw' must be updated to the latest version before it can record this account's sessions to Azure Blob Storage")
	e.assertUnchanged(t, s)
}

func TestGatewayCredentialsCloudAccountsNotImplemented(t *testing.T) {
	e := newEnv(t)
	e.accounts.account.AccountType = "aws-iam"
	gw, s := e.gatewaySession(t, nil)
	_, err := e.svc.CredentialsForGateway(context.Background(), gw, uuid.New(), s.ID)
	assertErr(t, err, 501, "Gateway sessions for aws-iam accounts are not available yet")
	e.assertUnchanged(t, s)
}

func TestGatewayCredentialsSignSSHCertificate(t *testing.T) {
	e := newEnv(t)
	ca, err := sshcert.CreateKeyPair(sshcert.KeyED25519)
	if err != nil {
		t.Fatal(err)
	}
	e.accounts.account.AccountType = "ssh"
	e.accounts.account.Credentials = map[string]any{"authMethod": "certificate", "username": "ubuntu"}
	e.accounts.account.InternalMetadata = map[string]any{"caPrivateKey": ca.PrivateKey}
	gw, s := e.gatewaySession(t, nil)

	fetched, err := e.svc.CredentialsForGateway(context.Background(), gw, uuid.New(), s.ID)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := fetched.Credentials["certificate"].(string)
	key, _ := fetched.Credentials["privateKey"].(string)
	if !strings.HasPrefix(cert, "ssh-ed25519-cert-v01@openssh.com ") || !strings.Contains(key, "OPENSSH PRIVATE KEY") {
		t.Fatalf("cert %q key %q", cert, key)
	}
}

func TestGatewayCredentialsWindowsADUsesSelectedHostAndQualifiedUser(t *testing.T) {
	e := newEnv(t)
	e.accounts.account.AccountType = "windows-ad"
	e.accounts.account.ConnectionDetails = map[string]any{"hosts": []any{"a.corp", "b.corp"}, "rdpPort": float64(3389), "domain": "corp.example.com"}
	e.accounts.account.Credentials = map[string]any{"username": "alice", "password": "p"}
	host := "b.corp"
	gw, s := e.gatewaySession(t, func(r *models.Record) { r.SelectedHost = &host })

	fetched, err := e.svc.CredentialsForGateway(context.Background(), gw, uuid.New(), s.ID)
	if err != nil {
		t.Fatal(err)
	}
	if fetched.Credentials["host"] != "b.corp" || fetched.Credentials["port"] != float64(3389) || fetched.Credentials["username"] != `CORP\alice` {
		t.Fatalf("credentials %+v", fetched.Credentials)
	}
	if _, leaked := fetched.Credentials["hosts"]; leaked {
		t.Fatal("hosts list must not reach the gateway")
	}
}
