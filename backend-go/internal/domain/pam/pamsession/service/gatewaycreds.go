package service

import (
	"context"
	"fmt"
	"maps"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/sshcert"
)

// GatewayStatus is what a session needs to know about a gateway before routing work to it.
type GatewayStatus struct {
	OrgID          uuid.UUID
	Name           string
	NeverConnected bool
	Capabilities   map[string]any
}

// GatewayDirectory reads gateways. FindGateway returns (nil, nil) when absent.
type GatewayDirectory interface {
	FindGateway(ctx context.Context, gatewayID uuid.UUID) (*GatewayStatus, error)
}

const azureBlobRecordingCapability = "azureBlobRecording"

func neverConnectedMessage(name string) string {
	return fmt.Sprintf("Gateway '%s' has never connected to Infisical. Start the gateway and try again.", name)
}

// assertGatewayCanServe refuses a gateway too old to enforce the account's result policies or to
// record to its storage backend; an older gateway ignores what it does not know.
func (s *Service) assertGatewayCanServe(ctx context.Context, gatewayID uuid.UUID, account *Account) error {
	required := models.ResultPolicyCapabilities(account.AccountType, account.TemplatePolicies)
	if len(required) > 0 {
		if err := s.assertGatewayCapabilities(ctx, gatewayID, required,
			"enforce this account's "+models.ResultPolicyNames(required)); err != nil {
			return err
		}
	}
	if models.RecordingBackendFromSettings(account.TemplateSettings) == models.StorageAzureBlob {
		return s.assertGatewayCapabilities(ctx, gatewayID, []string{azureBlobRecordingCapability},
			"record this account's sessions to Azure Blob Storage")
	}
	return nil
}

func (s *Service) assertGatewayCapabilities(ctx context.Context, gatewayID uuid.UUID, required []string, purpose string) error {
	gateway, err := s.deps.GatewayDirectory.FindGateway(ctx, gatewayID)
	if err != nil {
		return err
	}
	if gateway != nil && gateway.NeverConnected {
		return errutil.BadRequest("%s", neverConnectedMessage(gateway.Name))
	}
	name := gatewayID.String()
	if gateway != nil {
		name = gateway.Name
		supported := true
		for _, c := range required {
			if gateway.Capabilities[c] != true {
				supported = false
			}
		}
		if supported {
			return nil
		}
	}
	return errutil.BadRequest("Gateway '%s' must be updated to the latest version before it can %s", name, purpose)
}

// gatewayCredentials builds what a gateway needs to open the session against its account: the
// connection details merged with the credentials, with short-lived material minted for the session.
func (s *Service) gatewayCredentials(session *models.Session, account *Account, now time.Time) (map[string]any, error) {
	credentials := maps.Clone(account.Credentials)
	if credentials == nil {
		credentials = map[string]any{}
	}
	if credentials["authMethod"] == "certificate" {
		if err := signSessionCertificate(session, account, credentials, now); err != nil {
			return nil, err
		}
	}
	switch {
	case account.AccountType == "gcp-service-account", account.AccountType == "aws-iam", account.AccountType == "azure-cli":
		// TODO(port): pam-accounts. Minting GCP, AWS STS and Azure tokens needs the cloud federation helpers.
		return nil, errutil.NotImplemented("Gateway sessions for %s accounts are not available yet", account.AccountType)
	case credentials["authMethod"] == "aws-iam":
		// TODO(port): pam-accounts. RDS IAM auth tokens are minted by assuming the account's role.
		return nil, errutil.NotImplemented("Gateway sessions for AWS IAM authenticated databases are not available yet")
	}

	out := maps.Clone(models.GatewayConnectionDetails(account.AccountType, account.ConnectionDetails, session.SelectedHost()))
	if out == nil {
		out = map[string]any{}
	}
	if account.AccountType == "windows-ad" {
		username, _ := credentials["username"].(string)
		domain, _ := account.ConnectionDetails["domain"].(string)
		credentials["username"] = models.QualifyUsernameWithDomain(username, domain)
	}
	maps.Copy(out, credentials)
	return out, nil
}

// signSessionCertificate issues a client key and a user certificate valid for the rest of the session,
// when the account's SSH CA key is stored.
func signSessionCertificate(session *models.Session, account *Account, credentials map[string]any, now time.Time) error {
	if account.AccountType != "ssh" || account.InternalMetadata == nil {
		return nil
	}
	caPrivateKey, _ := account.InternalMetadata["caPrivateKey"].(string)
	if caPrivateKey == "" {
		return nil
	}
	algorithm := sshcert.KeyED25519
	if a, _ := account.InternalMetadata["caKeyAlgorithm"].(string); a != "" {
		algorithm = sshcert.KeyAlgorithm(a)
	}
	pair, err := sshcert.CreateKeyPair(algorithm)
	if err != nil {
		return errutil.BadRequest("Failed to create SSH key pair: %s", err.Error())
	}
	username, _ := credentials["username"].(string)
	cert, err := sshcert.CreateCert(now, sshcert.CertRequest{
		CAPrivateKey: caPrivateKey, ClientPublicKey: pair.PublicKey, KeyID: "pam-session-" + session.ID().String(),
		Principals: []string{username}, TTL: time.Duration(session.RemainingSeconds(now)) * time.Second,
		CertType: sshcert.CertUser,
	})
	if err != nil {
		return err
	}
	credentials["privateKey"] = pair.PrivateKey
	credentials["certificate"] = cert.SignedPublicKey
	return nil
}
