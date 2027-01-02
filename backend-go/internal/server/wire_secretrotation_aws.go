package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/sts"

	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	awsconnection "github.com/infisical/api/internal/domain/platform/appconnection/providers/aws"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/awsiamusersecret"
	"github.com/infisical/api/internal/platform/errutil"
)

const awsDefaultRegion = "us-east-1"

// rotationAWSIAM calls the IAM query API, which the SDK this module uses has no client for.
type rotationAWSIAM struct {
	deps       *registry.Deps
	connection *appconnmodels.Revealed
	region     string
}

func (a *rotationAWSIAM) config(ctx context.Context) (aws.Config, error) {
	return awsconnection.ClientConfig(ctx, a.deps, a.connection, a.region)
}

type iamAccessKey struct {
	AccessKeyID     string `xml:"AccessKeyId"`
	SecretAccessKey string `xml:"SecretAccessKey"`
	CreateDate      string `xml:"CreateDate"`
}

func (a *rotationAWSIAM) ListAccessKeys(ctx context.Context, userName string) ([]awsiamusersecret.AccessKey, error) {
	var out struct {
		Keys []iamAccessKey `xml:"ListAccessKeysResult>AccessKeyMetadata>member"`
	}
	if err := a.call(ctx, url.Values{"Action": {"ListAccessKeys"}, "UserName": {userName}}, &out); err != nil {
		return nil, err
	}
	keys := make([]awsiamusersecret.AccessKey, len(out.Keys))
	for i, k := range out.Keys {
		created, _ := time.Parse(time.RFC3339, k.CreateDate)
		keys[i] = awsiamusersecret.AccessKey{ID: k.AccessKeyID, CreatedAt: created}
	}
	return keys, nil
}

func (a *rotationAWSIAM) CreateAccessKey(ctx context.Context, userName string) (awsiamusersecret.Credential, error) {
	var out struct {
		Key iamAccessKey `xml:"CreateAccessKeyResult>AccessKey"`
	}
	if err := a.call(ctx, url.Values{"Action": {"CreateAccessKey"}, "UserName": {userName}}, &out); err != nil {
		return awsiamusersecret.Credential{}, err
	}
	return awsiamusersecret.Credential{AccessKeyID: out.Key.AccessKeyID, SecretAccessKey: out.Key.SecretAccessKey}, nil
}

func (a *rotationAWSIAM) DeleteAccessKey(ctx context.Context, userName, accessKeyID string) error {
	return a.call(ctx, url.Values{"Action": {"DeleteAccessKey"}, "UserName": {userName}, "AccessKeyId": {accessKeyID}}, nil)
}

// CheckKey asks STS who the key belongs to. Like the TS check, only an error AWS sent refuses the key.
func (a *rotationAWSIAM) CheckKey(ctx context.Context, c awsiamusersecret.Credential) error {
	cfg := aws.Config{
		Region: a.region, HTTPClient: a.deps.HTTPClient, RetryMaxAttempts: 2,
		Credentials: credentials.NewStaticCredentialsProvider(c.AccessKeyID, c.SecretAccessKey, ""),
	}
	_, err := sts.NewFromConfig(cfg).GetCallerIdentity(ctx, &sts.GetCallerIdentityInput{})
	var apiError interface{ ErrorMessage() string }
	if err != nil && errors.As(err, &apiError) {
		return errutil.BadRequest("Unable to validate credentials: %s", apiError.ErrorMessage())
	}
	return nil
}

func (a *rotationAWSIAM) call(ctx context.Context, form url.Values, out any) error {
	cfg, err := a.config(ctx)
	if err != nil {
		return err
	}
	creds, err := cfg.Credentials.Retrieve(ctx)
	if err != nil {
		return err
	}
	host, signingRegion := "https://iam.amazonaws.com/", awsDefaultRegion
	if strings.HasPrefix(cfg.Region, "us-gov-") {
		host, signingRegion = "https://iam.us-gov.amazonaws.com/", "us-gov-west-1"
	}
	form.Set("Version", "2010-05-08")
	body := form.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, host, strings.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	hash := sha256.Sum256([]byte(body))
	if err := v4.NewSigner().SignHTTP(ctx, creds, req, hex.EncodeToString(hash[:]), "iam", signingRegion, time.Now()); err != nil {
		return err
	}
	res, err := a.deps.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close() //nolint:errcheck // Only the body is read.
	if res.StatusCode != http.StatusOK {
		var failure struct {
			Message string `xml:"Error>Message"`
		}
		if xml.NewDecoder(res.Body).Decode(&failure) == nil && failure.Message != "" {
			return errors.New(failure.Message)
		}
		return fmt.Errorf("AWS responded with a status code of %d.", res.StatusCode)
	}
	if out == nil {
		return nil
	}
	return xml.NewDecoder(res.Body).Decode(out)
}
