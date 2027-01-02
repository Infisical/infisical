// Package service answers what the deployment itself is: today, which AWS account Infisical runs as.
// Spec: backend/src/lib/aws/instance-aws-account.ts.
//
// There is nothing stored, so the capability has no models or store: the answer comes from AWS STS and is
// remembered in process.
package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"log/slog"
	"sync"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

// "No credentials" is also what a slow instance metadata service reports at boot, so it is checked again
// after this long instead of being trusted forever.
const awsAccountRecheckAfter = 5 * time.Minute

const awsAccountLookupFailedMessage = "Infisical couldn't read its AWS account ID from AWS STS. Try again shortly. If it keeps failing, check that the instance can reach AWS STS and that the AWS App Connection access keys, if set, are valid."

// AwsCredentials are the AWS App Connection access keys set in the Server Console.
type AwsCredentials struct {
	AccessKeyID     string
	SecretAccessKey string
}

type AwsAccountStatus string

const (
	AwsAccountFound         AwsAccountStatus = "found"
	AwsAccountNoCredentials AwsAccountStatus = "no-credentials"
	AwsAccountFailed        AwsAccountStatus = "failed"
)

type AwsAccountLookup struct {
	Status    AwsAccountStatus
	AccountID string
}

// AwsIdentity asks AWS who the instance is. Nil credentials mean the default chain: the EC2 instance
// profile, ECS task role, or EKS IRSA / Pod Identity.
type AwsIdentity interface {
	LookupAccount(ctx context.Context, credentials *AwsCredentials) AwsAccountLookup
}

type Deps struct {
	AwsIdentity AwsIdentity
	Now         func() time.Time
	// IsTestMode keeps test servers from calling AWS.
	IsTestMode bool
}

type awsAccountAnswer struct {
	credentialsHash string
	accountID       *string
	checkedAt       time.Time
}

type awsAccountFlight struct {
	credentialsHash string
	done            chan struct{}
	result          AwsAccountLookup
}

type Service struct {
	logger *slog.Logger
	deps   *Deps

	mu       sync.Mutex
	cached   *awsAccountAnswer
	inFlight *awsAccountFlight
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// Only a hash of the credentials is kept, so the service never holds a second copy of the secret.
func hashCredentials(credentials *AwsCredentials) string {
	material := "default-chain"
	if credentials != nil {
		material = credentials.AccessKeyID + ":" + credentials.SecretAccessKey
	}
	sum := sha256.Sum256([]byte(material))
	return hex.EncodeToString(sum[:])
}

// AwsAccountID returns nil only when the instance has no AWS identity. A failed lookup is an error and is
// never remembered, so callers such as Terraform never mistake a transient failure for that answer.
func (s *Service) AwsAccountID(ctx context.Context, credentials *AwsCredentials) (*string, error) {
	if s.deps.IsTestMode {
		return nil, nil
	}
	credentialsHash := hashCredentials(credentials)

	s.mu.Lock()
	if c := s.cached; c != nil && c.credentialsHash == credentialsHash &&
		(c.accountID != nil || s.deps.Now().Sub(c.checkedAt) < awsAccountRecheckAfter) {
		s.mu.Unlock()
		return c.accountID, nil
	}
	flight := s.inFlight
	if flight == nil || flight.credentialsHash != credentialsHash {
		flight = &awsAccountFlight{credentialsHash: credentialsHash, done: make(chan struct{})}
		s.inFlight = flight
		// The lookup outlives the request that started it: others may be waiting on the same flight.
		go s.runLookup(context.WithoutCancel(ctx), flight, credentials)
	}
	s.mu.Unlock()

	select {
	case <-flight.done:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	switch flight.result.Status {
	case AwsAccountFound:
		return &flight.result.AccountID, nil
	case AwsAccountNoCredentials:
		return nil, nil
	default:
		return nil, errutil.GatewayTimeout("%s", awsAccountLookupFailedMessage)
	}
}

func (s *Service) runLookup(ctx context.Context, flight *awsAccountFlight, credentials *AwsCredentials) {
	result := s.deps.AwsIdentity.LookupAccount(ctx, credentials)

	s.mu.Lock()
	defer s.mu.Unlock()
	switch result.Status {
	case AwsAccountFound:
		s.cached = &awsAccountAnswer{credentialsHash: flight.credentialsHash, accountID: &result.AccountID, checkedAt: s.deps.Now()}
		s.logger.InfoContext(ctx, "AWS account detection: Infisical runs as AWS account "+result.AccountID)
	case AwsAccountNoCredentials:
		s.cached = &awsAccountAnswer{credentialsHash: flight.credentialsHash, checkedAt: s.deps.Now()}
	case AwsAccountFailed:
	}
	if s.inFlight == flight {
		s.inFlight = nil
	}
	flight.result = result
	close(flight.done)
}
