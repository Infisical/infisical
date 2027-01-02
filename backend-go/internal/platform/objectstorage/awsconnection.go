package objectstorage

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/sts"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	awsMethodAssumeRole = "assume-role"
	awsMethodAccessKey  = "access-key"

	certificateManagerProjectType = "cert-manager"

	assumedRoleSeconds = 900
)

// AWSConnection is a stored AWS app connection with its credentials decrypted.
// TODO(port): app-connections. This is the part of that unit's AWS client external storage needs.
type AWSConnection struct {
	OrgID string
	// ProjectID is empty for a connection that belongs to the org.
	ProjectID string
	Method    string
	Version   int

	roleARN         string
	stsEndpoint     string
	accessKeyID     string
	secretAccessKey string
}

// SetCredentialsJSON reads the decrypted credentials JSON of an AWS connection.
func (c *AWSConnection) SetCredentialsJSON(plaintext []byte) error {
	var stored struct {
		RoleARN         string `json:"roleArn"`
		STSEndpoint     string `json:"stsEndpoint"`
		AccessKeyID     string `json:"accessKeyId"`
		SecretAccessKey string `json:"secretAccessKey"`
	}
	if err := json.Unmarshal(plaintext, &stored); err != nil {
		return fmt.Errorf("objectstorage: AWS connection credentials are not JSON: %w", err)
	}
	c.roleARN, c.stsEndpoint = stored.RoleARN, stored.STSEndpoint
	c.accessKeyID, c.secretAccessKey = stored.AccessKeyID, stored.SecretAccessKey
	return nil
}

// externalIDs are the ExternalId values to try when assuming the connection's role, in order.
// Version 1 connections always used the org; later ones use the project when there is one. A
// Certificate Manager use tries the org first and falls back to the project, which older trust
// policies name.
func (c *AWSConnection) externalIDs(projectType string) []string {
	if c.Version < 2 {
		return []string{c.OrgID}
	}
	if projectType == certificateManagerProjectType {
		ids := []string{c.OrgID}
		if c.ProjectID != "" && c.ProjectID != c.OrgID {
			ids = append(ids, c.ProjectID)
		}
		return ids
	}
	if c.ProjectID != "" {
		return []string{c.ProjectID}
	}
	return []string{c.OrgID}
}

// stsSigningRegion reads the region out of a regional or PrivateLink STS endpoint
// (sts.eu-west-1.amazonaws.com, vpce-0abc.sts.eu-west-1.vpce.amazonaws.com): those reject a
// request signed for another region. usable is false for an empty or unparsable endpoint and for
// the global one (sts.amazonaws.com), where the SDK's own endpoint is used instead.
func stsSigningRegion(endpoint string) (region string, usable bool) {
	if endpoint == "" {
		return "", false
	}
	parsed, err := url.Parse(endpoint)
	if err != nil || parsed.Scheme == "" || parsed.Hostname() == "" {
		return "", false
	}
	labels := strings.Split(parsed.Hostname(), ".")
	service := slices.IndexFunc(labels, func(label string) bool { return label == "sts" || label == "sts-fips" })
	if service == -1 || service+1 >= len(labels) {
		return "", true
	}
	if labels[service+1] == "amazonaws" {
		return "", false
	}
	return labels[service+1], true
}

// assumeRoleCall is one STS AssumeRole request.
type assumeRoleCall struct {
	// Region signs the request.
	Region string
	// Endpoint overrides the SDK's STS endpoint when set.
	Endpoint   string
	RoleARN    string
	ExternalID string
}

// AWSCredentialSource turns AWS connections into credentials.
type AWSCredentialSource struct {
	Logger *slog.Logger
	// AccessKeyID and SecretAccessKey are the instance's own keys for assuming customer roles
	// (INF_APP_CONNECTION_AWS_*); when either is empty the AWS default credential chain is used.
	AccessKeyID     string
	SecretAccessKey string
	UseFIPSEndpoint bool
	// HTTP makes the STS requests. A connection's STS endpoint is customer input, so this is an
	// egress policy client.
	HTTP *http.Client

	// assumeRole is replaced in tests.
	assumeRole func(ctx context.Context, call assumeRoleCall) (Credentials, error)
}

// Credentials returns keys for the connection: its own access key, or a 15 minute session of the
// role it names.
func (s *AWSCredentialSource) Credentials(ctx context.Context, connection *AWSConnection, region, projectType string) (Credentials, error) {
	switch connection.Method {
	case awsMethodAccessKey:
		return Credentials{AccessKeyID: connection.accessKeyID, SecretAccessKey: connection.secretAccessKey, SessionToken: ""}, nil
	case awsMethodAssumeRole:
		return s.assumeConnectionRole(ctx, connection, region, projectType)
	default:
		return Credentials{}, fmt.Errorf("objectstorage: unsupported AWS connection method: %s", connection.Method)
	}
}

func (s *AWSCredentialSource) assumeConnectionRole(ctx context.Context, connection *AWSConnection, region, projectType string) (Credentials, error) {
	assumeRole := s.assumeRole
	if assumeRole == nil {
		assumeRole = s.callSTS
	}
	call := assumeRoleCall{Region: region, Endpoint: "", RoleARN: connection.roleARN, ExternalID: ""}
	if endpointRegion, usable := stsSigningRegion(connection.stsEndpoint); usable {
		call.Endpoint = connection.stsEndpoint
		if endpointRegion != "" {
			call.Region = endpointRegion
		}
	}

	var lastErr error
	for _, externalID := range connection.externalIDs(projectType) {
		call.ExternalID = externalID
		assumed, err := assumeRole(ctx, call)
		if err != nil {
			lastErr = err
			s.Logger.InfoContext(ctx, "AssumeRole with ExternalId failed, trying next candidate", "roleArn", connection.roleARN)
			continue
		}
		if assumed.AccessKeyID == "" || assumed.SecretAccessKey == "" {
			return Credentials{}, errutil.BadRequest("Failed to assume role - verify credentials and role configuration")
		}
		return assumed, nil
	}
	return Credentials{}, lastErr
}

func (s *AWSCredentialSource) callSTS(ctx context.Context, call assumeRoleCall) (Credentials, error) {
	loadOptions := []func(*config.LoadOptions) error{config.WithRegion(call.Region)}
	if s.AccessKeyID != "" && s.SecretAccessKey != "" {
		loadOptions = append(loadOptions, config.WithCredentialsProvider(
			credentials.NewStaticCredentialsProvider(s.AccessKeyID, s.SecretAccessKey, "")))
	}
	if call.Endpoint == "" && s.UseFIPSEndpoint {
		loadOptions = append(loadOptions, config.WithUseFIPSEndpoint(aws.FIPSEndpointStateEnabled))
	}
	cfg, err := config.LoadDefaultConfig(ctx, loadOptions...)
	if err != nil {
		return Credentials{}, err
	}
	client := sts.NewFromConfig(cfg, func(o *sts.Options) {
		// Only the STS request goes through the egress client: the default credential chain
		// must still reach the instance metadata address.
		o.HTTPClient = s.HTTP
		if call.Endpoint != "" {
			o.BaseEndpoint = aws.String(call.Endpoint)
		}
	})
	out, err := client.AssumeRole(ctx, &sts.AssumeRoleInput{
		RoleArn:         aws.String(call.RoleARN),
		RoleSessionName: aws.String("infisical-app-connection-" + uuid.NewString()),
		DurationSeconds: aws.Int32(assumedRoleSeconds),
		ExternalId:      aws.String(call.ExternalID),
	})
	if err != nil {
		return Credentials{}, noCredentials(err)
	}
	if out.Credentials == nil {
		return Credentials{}, nil
	}
	return Credentials{
		AccessKeyID:     aws.ToString(out.Credentials.AccessKeyId),
		SecretAccessKey: aws.ToString(out.Credentials.SecretAccessKey),
		SessionToken:    aws.ToString(out.Credentials.SessionToken),
	}, nil
}
