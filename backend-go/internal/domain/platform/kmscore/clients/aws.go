package clients

import (
	"context"
	"errors"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/kms"
	kmstypes "github.com/aws/aws-sdk-go-v2/service/kms/types"
	"github.com/aws/aws-sdk-go-v2/service/sts"
	"github.com/aws/smithy-go"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	awsCredentialAssumeRole = "assume-role"
	awsAssumeRoleSeconds    = 900
)

type awsClient struct {
	kms    *kms.Client
	inputs models.AwsInputs
}

func newAwsClient(ctx context.Context, p *Providers, inputs models.AwsInputs) (*awsClient, error) {
	options := []func(*config.LoadOptions) error{config.WithRegion(inputs.AwsRegion)}
	if p.FIPS {
		options = append(options, config.WithUseFIPSEndpoint(aws.FIPSEndpointStateEnabled))
	}
	httpClient := p.Egress.HTTPClient(requestTimeout)
	data := inputs.Credential.Data

	var creds aws.CredentialsProvider
	if inputs.Credential.Type == awsCredentialAssumeRole {
		// The role is assumed with the instance's own AWS identity, found by the SDK's default chain.
		base, err := config.LoadDefaultConfig(ctx, options...)
		if err != nil {
			return nil, awsError(err)
		}
		assumed, err := sts.NewFromConfig(base, func(o *sts.Options) { o.HTTPClient = httpClient }).AssumeRole(ctx, &sts.AssumeRoleInput{
			RoleArn:         aws.String(data.AssumeRoleArn),
			RoleSessionName: aws.String("infisical-kms-" + uuid.NewString()),
			DurationSeconds: aws.Int32(awsAssumeRoleSeconds),
			ExternalId:      data.ExternalID,
		})
		if err != nil {
			return nil, awsError(err)
		}
		if assumed.Credentials == nil || assumed.Credentials.AccessKeyId == nil || assumed.Credentials.SecretAccessKey == nil {
			return nil, errutil.BadRequest("Failed to assume role")
		}
		creds = credentials.NewStaticCredentialsProvider(
			*assumed.Credentials.AccessKeyId, *assumed.Credentials.SecretAccessKey, aws.ToString(assumed.Credentials.SessionToken),
		)
	} else {
		creds = credentials.NewStaticCredentialsProvider(data.AccessKey, data.SecretKey, "")
	}

	cfg, err := config.LoadDefaultConfig(ctx, append(options, config.WithCredentialsProvider(creds), config.WithHTTPClient(httpClient))...)
	if err != nil {
		return nil, awsError(err)
	}
	return &awsClient{kms: kms.NewFromConfig(cfg), inputs: inputs}, nil
}

func (c *awsClient) EnsureKey(ctx context.Context) (models.AwsInputs, error) {
	if c.inputs.KmsKeyID != nil && *c.inputs.KmsKeyID != "" {
		return c.inputs, nil
	}
	created, err := c.kms.CreateKey(ctx, &kms.CreateKeyInput{
		Tags: []kmstypes.Tag{{TagKey: aws.String("author"), TagValue: aws.String("infisical")}},
	})
	if err != nil {
		return models.AwsInputs{}, awsError(err)
	}
	if created.KeyMetadata == nil || created.KeyMetadata.KeyId == nil {
		return models.AwsInputs{}, errutil.BadRequest("Failed to generate kms key")
	}
	c.inputs.KmsKeyID = created.KeyMetadata.KeyId
	return c.inputs, nil
}

func (c *awsClient) ValidateConnection(ctx context.Context) error {
	_, err := c.kms.DescribeKey(ctx, &kms.DescribeKeyInput{KeyId: c.inputs.KmsKeyID})
	return awsError(err)
}

func (c *awsClient) Encrypt(ctx context.Context, plainText []byte) ([]byte, error) {
	out, err := c.kms.Encrypt(ctx, &kms.EncryptInput{KeyId: c.inputs.KmsKeyID, Plaintext: plainText})
	if err != nil {
		return nil, awsError(err)
	}
	if out.CiphertextBlob == nil {
		return nil, errors.New("encryption failed")
	}
	return out.CiphertextBlob, nil
}

func (c *awsClient) Decrypt(ctx context.Context, cipherText []byte) ([]byte, error) {
	out, err := c.kms.Decrypt(ctx, &kms.DecryptInput{KeyId: c.inputs.KmsKeyID, CiphertextBlob: cipherText})
	if err != nil {
		return nil, awsError(err)
	}
	if out.Plaintext == nil {
		return nil, errors.New("decryption failed")
	}
	return out.Plaintext, nil
}

func (c *awsClient) Close() error { return nil }

// awsFailure carries the message AWS sent, without the SDK's operation and
// request ID wrapping, so the API error reads like the one the Node SDK gave.
type awsFailure struct {
	message string
	cause   error
}

func (e *awsFailure) Error() string { return e.message }
func (e *awsFailure) Unwrap() error { return e.cause }

func awsError(err error) error {
	if err == nil {
		return nil
	}
	var api smithy.APIError
	if errors.As(err, &api) && api.ErrorMessage() != "" {
		return &awsFailure{message: api.ErrorMessage(), cause: err}
	}
	return err
}
