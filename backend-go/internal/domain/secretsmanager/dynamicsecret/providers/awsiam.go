package providers

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/iam"
	iamtypes "github.com/aws/aws-sdk-go-v2/service/iam/types"
	"github.com/aws/aws-sdk-go-v2/service/sts"
	ststypes "github.com/aws/aws-sdk-go-v2/service/sts/types"
	"github.com/aws/smithy-go"
	"github.com/google/uuid"
	"golang.org/x/sync/errgroup"

	"github.com/infisical/api/internal/platform/errutil"
)

const awsSTSMinDuration = 900

// AwsIam leases IAM users with access keys, or temporary STS credentials that expire on their own.
type AwsIam struct {
	HTTP *http.Client
	// InstanceAccessKeyID and InstanceSecretAccessKey are what assume-role calls STS with; empty uses the default chain.
	InstanceAccessKeyID, InstanceSecretAccessKey string
	IRSAEnabled                                  bool
}

type awsIamInputs struct {
	method, credentialType, region           string
	accessKey, secretAccessKey, roleArn      string
	awsPath, permissionBoundaryPolicyArn     string
	policyDocument, userGroups, policyArns   string
	sessionPolicyArns, sessionPolicyDocument string
	tags                                     []map[string]any
}

func parseAwsIamInputs(in Inputs) (*awsIamInputs, error) {
	trim := func(k string) string { return strings.TrimSpace(str(in, k)) }
	p := &awsIamInputs{
		method: trim("method"), credentialType: trim("credentialType"), region: trim("region"),
		accessKey: trim("accessKey"), secretAccessKey: trim("secretAccessKey"), roleArn: trim("roleArn"),
		awsPath: trim("awsPath"), permissionBoundaryPolicyArn: trim("permissionBoundaryPolicyArn"),
		policyDocument: trim("policyDocument"), userGroups: trim("userGroups"), policyArns: trim("policyArns"),
		sessionPolicyArns: trim("sessionPolicyArns"), sessionPolicyDocument: trim("sessionPolicyDocument"),
	}
	if p.method == "" {
		p.method = "access-key"
	}
	if p.credentialType == "" {
		p.credentialType = "iam-user"
	}
	if p.credentialType != "iam-user" && p.credentialType != "temporary-credentials" {
		return nil, errutil.Invalid("Invalid enum value. Expected 'iam-user' | 'temporary-credentials'", "credentialType")
	}
	if tags, ok := in["tags"].([]any); ok {
		for _, t := range tags {
			if m, ok := t.(map[string]any); ok {
				p.tags = append(p.tags, m)
			}
		}
	}
	required := map[string]string{"region": p.region}
	switch p.method {
	case "access-key":
		required["accessKey"], required["secretAccessKey"] = p.accessKey, p.secretAccessKey
		p.sessionPolicyArns, p.sessionPolicyDocument = "", ""
	case "assume-role":
		if p.roleArn == "" {
			return nil, errutil.Invalid("Role ARN required", "roleArn")
		}
	case "irsa":
		p.sessionPolicyArns, p.sessionPolicyDocument = "", ""
	default:
		return nil, errutil.Invalid("Invalid discriminator value. Expected 'access-key' | 'assume-role' | 'irsa'", "method")
	}
	for key, value := range required {
		if value == "" {
			return nil, errutil.Invalid("String must contain at least 1 character(s)", key)
		}
	}
	if p.method == "assume-role" {
		if p.credentialType == "temporary-credentials" {
			if len(csv(p.sessionPolicyArns, true)) > 10 {
				return nil, errutil.Invalid("AWS allows at most 10 managed policy ARNs as session policies", "sessionPolicyArns")
			}
			if len(p.sessionPolicyDocument) > 2048 {
				return nil, errutil.Invalid("AWS limits inline session policies to 2,048 characters of plaintext", "sessionPolicyDocument")
			}
		} else {
			if p.sessionPolicyArns != "" {
				return nil, errutil.Invalid("Session policy ARNs only apply to the Temporary Credentials credential type. Use Policy ARNs to grant permissions to created IAM users.", "sessionPolicyArns")
			}
			if p.sessionPolicyDocument != "" {
				return nil, errutil.Invalid("A session policy document only applies to the Temporary Credentials credential type. Use a policy document to grant permissions to created IAM users.", "sessionPolicyDocument")
			}
		}
	}
	return p, nil
}

// csv splits a comma-separated list, dropping empty entries; trim also trims each entry.
func csv(value string, trim bool) []string {
	var out []string
	for _, v := range strings.Split(value, ",") {
		if trim {
			v = strings.TrimSpace(v)
		}
		if v != "" {
			out = append(out, v)
		}
	}
	return out
}

func (p *awsIamInputs) secrets(extra ...string) []string {
	switch p.method {
	case "access-key":
		return append(extra, p.accessKey, p.secretAccessKey)
	case "assume-role":
		return append(extra, p.roleArn)
	}
	return extra
}

func (AwsIam) ValidateInputs(_ context.Context, in Inputs, _ ValidateMeta) (Inputs, error) {
	p, err := parseAwsIamInputs(in)
	if err != nil {
		return nil, err
	}
	out := Inputs{}
	for k, v := range in {
		if s, ok := v.(string); ok {
			v = strings.TrimSpace(s)
		}
		out[k] = v
	}
	out["method"], out["credentialType"] = p.method, p.credentialType
	return out, nil
}

func (a AwsIam) config(ctx context.Context, region string, creds aws.CredentialsProvider) (aws.Config, error) {
	options := []func(*awsconfig.LoadOptions) error{awsconfig.WithRegion(region), awsconfig.WithHTTPClient(a.HTTP)}
	if creds != nil {
		options = append(options, awsconfig.WithCredentialsProvider(creds))
	}
	return awsconfig.LoadDefaultConfig(ctx, options...)
}

func (a AwsIam) instanceSTS(ctx context.Context, region string) (*sts.Client, error) {
	var creds aws.CredentialsProvider
	if a.InstanceAccessKeyID != "" && a.InstanceSecretAccessKey != "" {
		creds = credentials.NewStaticCredentialsProvider(a.InstanceAccessKeyID, a.InstanceSecretAccessKey, "")
	}
	cfg, err := a.config(ctx, region, creds)
	if err != nil {
		return nil, err
	}
	return sts.NewFromConfig(cfg), nil
}

func (a AwsIam) requireIRSA() error {
	if !a.IRSAEnabled {
		return errutil.Unauthorized("Failed to get AWS credentials via IRSA: KUBERNETES_AUTO_FETCH_SERVICE_ACCOUNT_TOKEN is not enabled.")
	}
	return nil
}

func awsSessionPolicy(p *awsIamInputs, in *sts.AssumeRoleInput) {
	if p.sessionPolicyDocument != "" {
		in.Policy = aws.String(p.sessionPolicyDocument)
	}
	for _, arn := range csv(p.sessionPolicyArns, true) {
		in.PolicyArns = append(in.PolicyArns, ststypes.PolicyDescriptorType{Arn: aws.String(arn)})
	}
}

func (a AwsIam) iamClient(ctx context.Context, p *awsIamInputs, projectID string) (*iam.Client, error) {
	switch p.method {
	case "assume-role":
		client, err := a.instanceSTS(ctx, p.region)
		if err != nil {
			return nil, err
		}
		res, err := client.AssumeRole(ctx, &sts.AssumeRoleInput{
			RoleArn: aws.String(p.roleArn), RoleSessionName: aws.String("infisical-dynamic-secret-" + uuid.NewString()),
			DurationSeconds: aws.Int32(900), ExternalId: aws.String(projectID),
		})
		if err != nil {
			return nil, err
		}
		if res.Credentials == nil || res.Credentials.AccessKeyId == nil || res.Credentials.SecretAccessKey == nil {
			return nil, errutil.BadRequest("Failed to assume role - verify credentials and role configuration")
		}
		cfg, err := a.config(ctx, p.region, credentials.NewStaticCredentialsProvider(*res.Credentials.AccessKeyId, *res.Credentials.SecretAccessKey, aws.ToString(res.Credentials.SessionToken)))
		if err != nil {
			return nil, err
		}
		return iam.NewFromConfig(cfg), nil
	case "irsa":
		if err := a.requireIRSA(); err != nil {
			return nil, err
		}
		cfg, err := a.config(ctx, p.region, nil)
		if err != nil {
			return nil, err
		}
		return iam.NewFromConfig(cfg), nil
	}
	cfg, err := a.config(ctx, p.region, credentials.NewStaticCredentialsProvider(p.accessKey, p.secretAccessKey, ""))
	if err != nil {
		return nil, err
	}
	return iam.NewFromConfig(cfg), nil
}

// awsMessage is the message the JS SDK puts on its errors: the service's message without the request envelope.
func awsMessage(err error) string {
	var apiErr smithy.APIError
	if errors.As(err, &apiErr) {
		return apiErr.ErrorMessage()
	}
	return errorMessage(err).Error()
}

func (a AwsIam) ValidateConnection(ctx context.Context, in Inputs, projectID string) error {
	p, err := parseAwsIamInputs(in)
	if err != nil {
		return err
	}
	if err := a.validateConnection(ctx, p, projectID); err != nil {
		return connectFailed(errors.New(awsMessage(err)), p.secrets()...)
	}
	return nil
}

func (a AwsIam) validateConnection(ctx context.Context, p *awsIamInputs, projectID string) error {
	if p.credentialType == "temporary-credentials" {
		switch p.method {
		case "access-key":
			cfg, err := a.config(ctx, p.region, credentials.NewStaticCredentialsProvider(p.accessKey, p.secretAccessKey, ""))
			if err != nil {
				return err
			}
			_, err = sts.NewFromConfig(cfg).GetSessionToken(ctx, &sts.GetSessionTokenInput{DurationSeconds: aws.Int32(awsSTSMinDuration)})
			return err
		case "assume-role":
			client, err := a.instanceSTS(ctx, p.region)
			if err != nil {
				return err
			}
			input := &sts.AssumeRoleInput{
				RoleArn: aws.String(p.roleArn), RoleSessionName: aws.String("infisical-validation-" + uuid.NewString()),
				DurationSeconds: aws.Int32(awsSTSMinDuration), ExternalId: aws.String(projectID),
			}
			awsSessionPolicy(p, input)
			_, err = client.AssumeRole(ctx, input)
			return err
		}
	}
	client, err := a.iamClient(ctx, p, projectID)
	if err != nil {
		return err
	}
	_, err = client.GetUser(ctx, &iam.GetUserInput{})
	if err != nil && p.method != "access-key" && strings.Contains(awsMessage(err), "Must specify userName when calling with non-User credentials") {
		return nil
	}
	return err
}

func (a AwsIam) Create(ctx context.Context, req CreateRequest) (*Issued, error) {
	p, err := parseAwsIamInputs(req.Inputs)
	if err != nil {
		return nil, err
	}
	if p.credentialType == "temporary-credentials" {
		issued, err := a.temporaryCredentials(ctx, p, req)
		if err != nil {
			message := awsMessage(err)
			var apiErr smithy.APIError
			if errors.As(err, &apiErr) {
				message = apiErr.ErrorCode() + ": " + message
			}
			return nil, errutil.BadRequest("Failed to create temporary credentials: %s", sanitize(message, p.secrets()...))
		}
		return issued, nil
	}
	client, err := a.iamClient(ctx, p, req.ProjectID)
	if err != nil {
		return nil, err
	}
	username, err := generateUsername(req, usernameOptions{})
	if err != nil {
		return nil, err
	}
	issued, err := a.createUser(ctx, client, p, username)
	if err != nil {
		return nil, createFailed(errors.New(awsMessage(err)), p.secrets(username)...)
	}
	return issued, nil
}

func (a AwsIam) temporaryCredentials(ctx context.Context, p *awsIamInputs, req CreateRequest) (*Issued, error) {
	duration := int32(time.Until(req.ExpireAt) / time.Second)
	if duration <= 0 {
		return nil, errutil.BadRequest("Expiration time must be in the future")
	}
	var creds *ststypes.Credentials
	var entityID, missing string
	switch p.method {
	case "assume-role":
		client, err := a.instanceSTS(ctx, p.region)
		if err != nil {
			return nil, err
		}
		input := &sts.AssumeRoleInput{
			RoleArn: aws.String(p.roleArn), RoleSessionName: aws.String("infisical-temp-cred-" + uuid.NewString()),
			DurationSeconds: aws.Int32(duration), ExternalId: aws.String(req.ProjectID),
		}
		awsSessionPolicy(p, input)
		res, err := client.AssumeRole(ctx, input)
		if err != nil {
			return nil, err
		}
		creds, entityID, missing = res.Credentials, "assume-role-", "Failed to assume role - verify credentials and role configuration"
	case "access-key", "irsa":
		var provider aws.CredentialsProvider
		entityID, missing = "session-token-", "Failed to get session token - verify credentials and permissions"
		if p.method == "irsa" {
			if err := a.requireIRSA(); err != nil {
				return nil, err
			}
			entityID, missing = "irsa-session-", "Failed to get session token - verify IRSA credentials and permissions"
		} else {
			provider = credentials.NewStaticCredentialsProvider(p.accessKey, p.secretAccessKey, "")
		}
		cfg, err := a.config(ctx, p.region, provider)
		if err != nil {
			return nil, err
		}
		res, err := sts.NewFromConfig(cfg).GetSessionToken(ctx, &sts.GetSessionTokenInput{DurationSeconds: aws.Int32(duration)})
		if err != nil {
			return nil, err
		}
		creds = res.Credentials
	}
	if creds == nil || creds.AccessKeyId == nil || creds.SecretAccessKey == nil || creds.SessionToken == nil {
		return nil, errutil.BadRequest("%s", missing)
	}
	return &Issued{
		EntityID: entityID + randomString(alphaNumeric, 8),
		Data:     map[string]any{"ACCESS_KEY": *creds.AccessKeyId, "SECRET_ACCESS_KEY": *creds.SecretAccessKey, "SESSION_TOKEN": *creds.SessionToken},
	}, nil
}

func (a AwsIam) createUser(ctx context.Context, client *iam.Client, p *awsIamInputs, username string) (*Issued, error) {
	tags := []iamtypes.Tag{{Key: aws.String("createdBy"), Value: aws.String("infisical-dynamic-secret")}}
	for _, t := range p.tags {
		tags = append(tags, iamtypes.Tag{Key: aws.String(fmt.Sprint(t["key"])), Value: aws.String(fmt.Sprint(t["value"]))})
	}
	input := &iam.CreateUserInput{UserName: aws.String(username), Tags: tags}
	if p.awsPath != "" {
		input.Path = aws.String(p.awsPath)
	}
	if p.permissionBoundaryPolicyArn != "" {
		input.PermissionsBoundary = aws.String(p.permissionBoundaryPolicyArn)
	}
	created, err := client.CreateUser(ctx, input)
	if err != nil {
		return nil, err
	}
	if created.User == nil {
		return nil, errutil.BadRequest("Failed to create AWS IAM User")
	}
	group, gctx := errgroup.WithContext(ctx)
	group.SetLimit(5)
	for _, name := range csv(p.userGroups, false) {
		group.Go(func() error {
			_, err := client.AddUserToGroup(gctx, &iam.AddUserToGroupInput{UserName: created.User.UserName, GroupName: aws.String(name)})
			return err
		})
	}
	if err := group.Wait(); err != nil {
		return nil, err
	}
	group, gctx = errgroup.WithContext(ctx)
	group.SetLimit(5)
	for _, arn := range csv(p.policyArns, false) {
		group.Go(func() error {
			_, err := client.AttachUserPolicy(gctx, &iam.AttachUserPolicyInput{UserName: created.User.UserName, PolicyArn: aws.String(arn)})
			return err
		})
	}
	if err := group.Wait(); err != nil {
		return nil, err
	}
	if p.policyDocument != "" {
		if _, err := client.PutUserPolicy(ctx, &iam.PutUserPolicyInput{
			UserName: created.User.UserName, PolicyName: aws.String("infisical-dynamic-policy-" + randomString(alphaNumeric, 4)),
			PolicyDocument: aws.String(p.policyDocument),
		}); err != nil {
			return nil, err
		}
	}
	key, err := client.CreateAccessKey(ctx, &iam.CreateAccessKeyInput{UserName: created.User.UserName})
	if err != nil {
		return nil, err
	}
	if key.AccessKey == nil {
		return nil, errutil.BadRequest("Failed to create AWS IAM User access key")
	}
	return &Issued{EntityID: username, Data: map[string]any{
		"ACCESS_KEY": aws.ToString(key.AccessKey.AccessKeyId), "SECRET_ACCESS_KEY": aws.ToString(key.AccessKey.SecretAccessKey), "USERNAME": username,
	}}, nil
}

// Revoke detaches everything from the IAM user, then deletes it. Temporary credentials expire on their own.
func (a AwsIam) Revoke(ctx context.Context, req RevokeRequest) (string, error) {
	p, err := parseAwsIamInputs(req.Inputs)
	if err != nil {
		return "", err
	}
	if p.credentialType == "temporary-credentials" {
		return req.EntityID, nil
	}
	client, err := a.iamClient(ctx, p, req.ProjectID)
	if err != nil {
		return "", err
	}
	user := aws.String(req.EntityID)
	if err := detachIAMUser(ctx, client, user); err != nil {
		return "", errutil.BadRequest("%s", awsMessage(err))
	}
	if _, err := client.DeleteUser(ctx, &iam.DeleteUserInput{UserName: user}); err != nil {
		return "", revokeFailed(errors.New(awsMessage(err)), p.secrets(req.EntityID)...)
	}
	return req.EntityID, nil
}

func detachIAMUser(ctx context.Context, client *iam.Client, user *string) error {
	groups, err := client.ListGroupsForUser(ctx, &iam.ListGroupsForUserInput{UserName: user})
	if err != nil {
		return err
	}
	for _, g := range groups.Groups {
		if _, err := client.RemoveUserFromGroup(ctx, &iam.RemoveUserFromGroupInput{UserName: user, GroupName: g.GroupName}); err != nil {
			return err
		}
	}
	keys, err := client.ListAccessKeys(ctx, &iam.ListAccessKeysInput{UserName: user})
	if err != nil {
		return err
	}
	for _, k := range keys.AccessKeyMetadata {
		if _, err := client.DeleteAccessKey(ctx, &iam.DeleteAccessKeyInput{UserName: user, AccessKeyId: k.AccessKeyId}); err != nil {
			return err
		}
	}
	inline, err := client.ListUserPolicies(ctx, &iam.ListUserPoliciesInput{UserName: user})
	if err != nil {
		return err
	}
	for _, name := range inline.PolicyNames {
		if _, err := client.DeleteUserPolicy(ctx, &iam.DeleteUserPolicyInput{UserName: user, PolicyName: aws.String(name)}); err != nil {
			return err
		}
	}
	attached, err := client.ListAttachedUserPolicies(ctx, &iam.ListAttachedUserPoliciesInput{UserName: user})
	if err != nil {
		return err
	}
	for _, policy := range attached.AttachedPolicies {
		if _, err := client.DetachUserPolicy(ctx, &iam.DetachUserPolicyInput{UserName: user, PolicyArn: policy.PolicyArn}); err != nil {
			return err
		}
	}
	return nil
}

func (AwsIam) Renew(_ context.Context, _ Inputs, entityID string, _ time.Time, _ string) (string, error) {
	return entityID, nil
}

func (AwsIam) PersistedLeaseFields() []string { return nil }
