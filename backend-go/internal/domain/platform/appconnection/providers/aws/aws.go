package aws

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/kms"
	kmstypes "github.com/aws/aws-sdk-go-v2/service/kms/types"
	"github.com/aws/aws-sdk-go-v2/service/sts"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	provider       = models.ProviderAWS
	assumeRole     = "assume-role"
	accessKey      = "access-key"
	defaultRegion  = "us-east-1"
	parameterStore = "aws-parameter-store"
	secretsManager = "aws-secrets-manager"
	keyEnv         = "INF_APP_CONNECTION_AWS_ACCESS_KEY_ID"
	secretEnv      = "INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY"
)

var regions = strings.Fields("us-east-1 us-east-2 us-west-1 us-west-2 us-gov-east-1 us-gov-west-1 af-south-1 ap-east-1 ap-south-1 ap-south-2 ap-northeast-1 ap-northeast-2 ap-northeast-3 ap-southeast-1 ap-southeast-2 ap-southeast-3 ap-southeast-4 ca-central-1 eu-central-1 eu-central-2 eu-west-1 eu-west-2 eu-west-3 eu-south-1 eu-south-2 eu-north-1 me-south-1 me-central-1 sa-east-1")

func init() {
	registry.Register(registry.Definition{
		App: provider,
		Methods: []registry.Method{
			{Method: assumeRole, Name: "Assume Role", Sanitized: []string{"stsEndpoint"}, Credentials: credschema.Object{Fields: []credschema.Field{
				{Name: "roleArn", Trim: true, Min: 1, MinMsg: "Role ARN required"},
				{Name: "stsEndpoint", Trim: true, Optional: true, URL: true, URLMsg: "STS endpoint must be a valid URL", Check: checkEndpoint},
			}}},
			{Method: accessKey, Name: "Access Key", Sanitized: []string{"accessKeyId"}, Credentials: credschema.Object{Fields: []credschema.Field{
				{Name: "accessKeyId", Trim: true, Min: 1, MinMsg: "Access Key ID required"},
				{Name: "secretAccessKey", Trim: true, Min: 1, MinMsg: "Secret Access Key required"},
			}}},
		},
		OptionExtras: func(env registry.Env) map[string]any {
			if id := env[keyEnv]; id != "" {
				return map[string]any{"accessKeyId": id}
			}
			return nil
		},
		Validate: validate, Routes: registerLookups,
	})
}

func checkEndpoint(raw any) string {
	value, ok := raw.(string)
	if !ok {
		return "STS endpoint must be a valid URL"
	}
	_, message := parseEndpoint(value)
	return message
}

func parseEndpoint(value string) (endpoint *url.URL, message string) {
	if !strings.HasPrefix(value, "https://") {
		return nil, "STS endpoint must use HTTPS"
	}
	u, err := url.Parse(value)
	if err != nil || u.User != nil || !isAWSDomain(u.Hostname()) {
		return nil, "STS endpoint hostname must be an AWS-owned domain (e.g. .amazonaws.com or .amazonaws.com.cn). Custom or third-party hosts are not permitted."
	}
	return u, ""
}

func isAWSDomain(host string) bool {
	host = strings.ToLower(host)
	return strings.HasSuffix(host, ".amazonaws.com") || strings.HasSuffix(host, ".amazonaws.com.cn")
}

func stsTarget(c models.Credentials, region string) (endpoint, signingRegion string, err error) {
	endpoint = c.String("stsEndpoint")
	if endpoint == "" {
		return "", region, nil
	}
	u, msg := parseEndpoint(endpoint)
	if msg != "" {
		return "", "", errutil.BadRequest("%s", msg)
	}
	labels := strings.Split(strings.ToLower(u.Hostname()), ".")
	for i, label := range labels[:len(labels)-1] {
		if (label == "sts" || label == "sts-fips") && slices.Contains(regions, labels[i+1]) {
			return endpoint, labels[i+1], nil
		}
	}
	return "", "", errutil.BadRequest("STS endpoint must target a supported AWS region. %q does not resolve to a supported region.", endpoint)
}

func connectionConfig(c *models.Revealed) *registry.ValidateInput {
	return &registry.ValidateInput{Method: c.Method, Credentials: c.Credentials, OrgID: c.OrgID, ProjectID: c.ProjectID, ProjectType: c.ProjectType, Version: c.Version}
}

func clientConfig(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput, region string) (aws.Config, error) {
	cfg := aws.Config{Region: region, HTTPClient: deps.HTTPClient}
	if in.Method == accessKey {
		id := in.Credentials.String("accessKeyId")
		secret := in.Credentials.String("secretAccessKey")
		cfg.Credentials = credentials.NewStaticCredentialsProvider(id, secret, "")
		return cfg, nil
	}
	endpoint, signRegion, err := stsTarget(in.Credentials, region)
	if err != nil {
		return cfg, err
	}
	env, err := deps.Env(ctx)
	if err != nil {
		return cfg, err
	}
	options := []func(*config.LoadOptions) error{config.WithRegion(signRegion), config.WithHTTPClient(deps.HTTPClient)}
	if env[keyEnv] != "" && env[secretEnv] != "" {
		options = append(options, config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(env[keyEnv], env[secretEnv], "")))
	}
	source, err := config.LoadDefaultConfig(ctx, options...)
	if err != nil {
		return cfg, err
	}
	client := stsClient(&source, endpoint)
	externalIDs := []string{in.OrgID.String()}
	if in.Version >= 2 && in.ProjectID != "" {
		if in.ProjectType == "cert-manager" {
			if in.ProjectID != externalIDs[0] {
				externalIDs = append(externalIDs, in.ProjectID)
			}
		} else {
			externalIDs[0] = in.ProjectID
		}
	}
	role := in.Credentials.String("roleArn")
	var result *sts.AssumeRoleOutput
	for _, id := range externalIDs {
		result, err = client.AssumeRole(ctx, &sts.AssumeRoleInput{RoleArn: aws.String(role), RoleSessionName: aws.String("infisical-app-connection-" + uuid.NewString()), DurationSeconds: aws.Int32(900), ExternalId: aws.String(id)})
		if err == nil {
			break
		}
	}
	if err != nil {
		return cfg, err
	}
	if result.Credentials == nil || aws.ToString(result.Credentials.AccessKeyId) == "" || aws.ToString(result.Credentials.SecretAccessKey) == "" {
		return cfg, errutil.BadRequest("Failed to assume role - verify credentials and role configuration")
	}
	c := result.Credentials
	cfg.Credentials = credentials.NewStaticCredentialsProvider(aws.ToString(c.AccessKeyId), aws.ToString(c.SecretAccessKey), aws.ToString(c.SessionToken))
	return cfg, nil
}

func stsClient(cfg *aws.Config, endpoint string) *sts.Client {
	return sts.NewFromConfig(*cfg, func(o *sts.Options) {
		if endpoint != "" {
			o.BaseEndpoint = aws.String(endpoint)
		}
	})
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	cfg, err := clientConfig(ctx, deps, in, defaultRegion)
	if err == nil {
		endpoint, region, targetErr := stsTarget(in.Credentials, defaultRegion)
		if targetErr != nil {
			return nil, targetErr
		}
		cfg.Region = region
		_, err = stsClient(&cfg, endpoint).GetCallerIdentity(ctx, &sts.GetCallerIdentityInput{})
	}
	if err != nil {
		var refusal *errutil.Error
		if errors.As(err, &refusal) {
			return nil, err
		}
		var apiError interface {
			ErrorCode() string
			ErrorMessage() string
		}
		if errors.As(err, &apiError) {
			return nil, errutil.InternalServer("Unable to validate credentials: %s", apiError.ErrorMessage())
		}
		return nil, errutil.BadRequest("Unable to validate connection: verify credentials")
	}
	return in.Credentials, nil
}

type kmsRequest struct {
	ConnectionID string `path:"connectionId"`
	Region       string `query:"region" validate:"required"`
	Destination  string `query:"destination" validate:"required,oneof=aws-parameter-store aws-secrets-manager"`
}
type key struct {
	Alias string `json:"alias"`
	ID    string `json:"id"`
}
type kmsResponse struct {
	Keys []key `json:"kmsKeys"`
}
type user struct {
	UserName string `json:"UserName"`
	Arn      string `json:"Arn"`
}
type usersResponse struct {
	Users []user `json:"iamUsers"`
}

func registerLookups(r *route.Router, deps *registry.RouteDeps) {
	modes := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	route.Register(r, route.Route[kmsRequest, kmsResponse]{
		Method: http.MethodGet, Path: "/{connectionId}/kms-keys", OperationID: "listAwsKmsKeys", Auth: modes, RateLimit: route.ReadLimit,
		Validate: func(_ context.Context, req *kmsRequest) error {
			if !slices.Contains(regions, req.Region) {
				return errutil.Invalid("Invalid AWS region", "region")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *kmsRequest) (*kmsResponse, error) {
			lookup := registry.LookupRequest{ConnectionID: req.ConnectionID}
			connection, err := lookup.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			cfg, err := clientConfig(ctx, deps.Deps, connectionConfig(connection), req.Region)
			if err != nil {
				return nil, err
			}
			keys, err := listKeys(ctx, kms.NewFromConfig(cfg), req.Destination)
			return &kmsResponse{Keys: keys}, err
		},
	})
	route.Register(r, route.Route[registry.LookupRequest, usersResponse]{
		Method: http.MethodGet, Path: "/{connectionId}/users", OperationID: "listAwsIamUsers", Auth: modes, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*usersResponse, error) {
			connection, err := req.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			cfg, err := clientConfig(ctx, deps.Deps, connectionConfig(connection), defaultRegion)
			if err != nil {
				return nil, err
			}
			users, err := listUsers(ctx, deps.Deps, &cfg)
			return &usersResponse{Users: users}, err
		},
	})
}

func listKeys(ctx context.Context, client *kms.Client, destination string) ([]key, error) {
	paginator := kms.NewListAliasesPaginator(client, &kms.ListAliasesInput{Limit: aws.Int32(100)}, func(o *kms.ListAliasesPaginatorOptions) { o.StopOnDuplicateToken = true })
	out := []key{}
	for paginator.HasMorePages() {
		page, err := paginator.NextPage(ctx)
		if err != nil {
			return nil, err
		}
		for _, alias := range page.Aliases {
			id, name := aws.ToString(alias.TargetKeyId), aws.ToString(alias.AliasName)
			if id == "" {
				continue
			}
			description, err := client.DescribeKey(ctx, &kms.DescribeKeyInput{KeyId: alias.TargetKeyId})
			if err != nil {
				return nil, err
			}
			if (destination == parameterStore && name == "alias/aws/ssm") || (destination == secretsManager && name == "alias/aws/secretsmanager") {
				out = append(out, key{Alias: name, ID: id})
			} else if m := description.KeyMetadata; !strings.Contains(name, "alias/aws/") && m != nil && m.KeyUsage == kmstypes.KeyUsageTypeEncryptDecrypt && m.KeySpec == kmstypes.KeySpecSymmetricDefault {
				out = append(out, key{Alias: name, ID: id})
			}
		}
	}
	return out, nil
}

func listUsers(ctx context.Context, deps *registry.Deps, cfg *aws.Config) ([]user, error) {
	creds, err := cfg.Credentials.Retrieve(ctx)
	if err != nil {
		return nil, err
	}
	host, region := "https://iam.amazonaws.com/", defaultRegion
	if strings.HasPrefix(cfg.Region, "us-gov-") {
		host, region = "https://iam.us-gov.amazonaws.com/", "us-gov-west-1"
	}
	out := []user{}
	form := url.Values{"Action": {"ListUsers"}, "Version": {"2010-05-08"}, "MaxItems": {"100"}}
	for {
		body := form.Encode()
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, host, strings.NewReader(body))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		hash := sha256.Sum256([]byte(body))
		if err := v4.NewSigner().SignHTTP(ctx, creds, req, hex.EncodeToString(hash[:]), "iam", region, time.Now()); err != nil {
			return nil, err
		}
		var page struct {
			Result struct {
				Users  []user `xml:"Users>member"`
				Marker string
			} `xml:"ListUsersResult"`
		}
		if err := readUsersPage(deps, req, &page); err != nil {
			return nil, err
		}
		out = append(out, page.Result.Users...)
		if page.Result.Marker == "" || page.Result.Marker == form.Get("Marker") {
			return out, nil
		}
		form.Set("Marker", page.Result.Marker)
	}
}

func readUsersPage(deps *registry.Deps, req *http.Request, page any) error {
	res, err := deps.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close() //nolint:errcheck // This request only reads the response body.
	if res.StatusCode != http.StatusOK {
		return &registry.ResponseError{Status: res.StatusCode}
	}
	return xml.NewDecoder(res.Body).Decode(page)
}

// Regions is every AWS region a connection may target (the TS AWSRegion enum).
func Regions() []string { return slices.Clone(regions) }

// ClientConfig builds an AWS SDK config for the connection in region, assuming its role when it uses
// one. ProjectType on conn decides which external IDs the role is assumed with.
func ClientConfig(ctx context.Context, deps *registry.Deps, conn *models.Revealed, region string) (aws.Config, error) {
	return clientConfig(ctx, deps, connectionConfig(conn), region)
}
