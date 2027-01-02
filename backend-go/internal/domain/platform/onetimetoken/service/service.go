// Package service issues and consumes the single-use codes sent to users.
package service

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"math"
	"math/big"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/onetimetoken/models"
	"github.com/infisical/api/internal/domain/platform/onetimetoken/store"
	"github.com/infisical/api/internal/platform/crypto/password"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	// Each insert row binds a handful of values, so a chunk this size stays well under Postgres's limits.
	issueChunkSize = 1000
	signupOTPTries = 3
	// Compared against when no token exists, so a missing token takes as long as a wrong code.
	dummyHash = "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy"
)

type Stores struct {
	Tokens store.Store
}

type Config struct {
	// AuthSecret (AUTH_SECRET) is the HMAC pepper for signup codes.
	AuthSecret string
	// SaltRounds (SALT_ROUNDS) is the cost of the stored token hashes.
	SaltRounds int
	// SignupOTPLifetime is how long a signup code lasts.
	SignupOTPLifetime time.Duration
}

type Deps struct {
	Store      store.Store
	Tx         pgtx.Runner[Stores]
	SignupOTPs store.SignupOTPCache
	Config     Config
	// Now is the clock; nil means time.Now.
	Now func() time.Time
}

type Service struct {
	deps *Deps
	now  func() time.Time
}

func New(deps *Deps) *Service {
	now := deps.Now
	if now == nil {
		now = time.Now
	}
	return &Service{deps: deps, now: now}
}

func invalidToken() error { return errutil.BadRequest("Invalid token") }

func invalidSignupOTP() error { return errutil.Unauthorized("Invalid token").WithName("InvalidToken") }

func generateCode(format models.CodeFormat) (string, error) {
	if format.IsSixDigit() {
		// 100000 to 999998: the range the TS backend draws from.
		n, err := rand.Int(rand.Reader, big.NewInt(899_999))
		if err != nil {
			return "", fmt.Errorf("generate one-time code: %w", err)
		}
		return fmt.Sprintf("%d", n.Int64()+100_000), nil
	}
	raw := make([]byte, format.HexBytes)
	// crypto/rand.Read never returns an error; it aborts the process if the OS source fails.
	_, _ = rand.Read(raw)
	return hex.EncodeToString(raw), nil
}

type IssueInput struct {
	Type   models.TokenType
	UserID string
	// OrgID is empty for a token that belongs to no organization.
	OrgID   string
	AliasID *string
	Payload *string
}

func (s *Service) prepare(in IssueInput) (code string, token models.NewToken, err error) {
	policy, ok := models.PolicyFor(in.Type)
	if !ok {
		return "", models.NewToken{}, fmt.Errorf("unknown one-time token type %q", in.Type)
	}
	code, err = generateCode(policy.Format)
	if err != nil {
		return "", models.NewToken{}, err
	}
	hash, err := password.Hash(code, s.deps.Config.SaltRounds)
	if err != nil {
		return "", models.NewToken{}, err
	}
	return code, models.NewToken{
		Key:       models.Key{Type: in.Type, UserID: in.UserID, OrgID: in.OrgID},
		TokenHash: hash, ExpiresAt: s.now().Add(policy.Lifetime), TriesLeft: policy.TriesLeft,
		AliasID: in.AliasID, Payload: in.Payload,
	}, nil
}

// Issue replaces the user's token of this type (and organization) and returns the code to send.
func (s *Service) Issue(ctx context.Context, in IssueInput) (string, error) {
	code, token, err := s.prepare(in)
	if err != nil {
		return "", err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, stores Stores, _ *pgtx.Tx) error {
		if _, err := stores.Tokens.Delete(ctx, token.Key); err != nil {
			return err
		}
		return stores.Tokens.InsertMany(ctx, []models.NewToken{token})
	})
	if err != nil {
		return "", err
	}
	return code, nil
}

type IssuedToken struct {
	UserID string
	OrgID  string
	Code   string
}

// IssueMany issues a token to each of many users. Every input names an organization. It commits a
// chunk at a time, so a failure can leave earlier chunks issued.
func (s *Service) IssueMany(ctx context.Context, inputs []IssueInput) ([]IssuedToken, error) {
	issued := make([]IssuedToken, 0, len(inputs))
	for start := 0; start < len(inputs); start += issueChunkSize {
		chunk := inputs[start:min(start+issueChunkSize, len(inputs))]
		// Hashing is CPU-bound and holds no connection, so it runs before the transaction opens.
		tokens := make([]models.NewToken, len(chunk))
		keys := make([]models.Key, len(chunk))
		chunkIssued := make([]IssuedToken, len(chunk))
		for i, in := range chunk {
			code, token, err := s.prepare(in)
			if err != nil {
				return nil, err
			}
			tokens[i], keys[i] = token, token.Key
			chunkIssued[i] = IssuedToken{UserID: in.UserID, OrgID: in.OrgID, Code: code}
		}
		err := s.deps.Tx.Run(ctx, func(ctx context.Context, stores Stores, _ *pgtx.Tx) error {
			if err := stores.Tokens.DeleteMany(ctx, keys); err != nil {
				return err
			}
			return stores.Tokens.InsertMany(ctx, tokens)
		})
		if err != nil {
			return nil, err
		}
		issued = append(issued, chunkIssued...)
	}
	return issued, nil
}

// Consume deletes the token when the code matches and returns it. A wrong code uses up a try, if
// the token counts them. The result is nil when another request consumed the token first.
func (s *Service) Consume(ctx context.Context, key models.Key, code string) (*models.OneTimeToken, error) {
	// Primary: the token may have been issued a moment ago.
	token, err := s.deps.Store.Find(ctx, key, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	// The hash comparison runs whether or not a token exists, before any of the checks below.
	hash := dummyHash
	if token != nil {
		hash = token.TokenHash()
	}
	isValidCode, err := password.Compare(code, hash)
	if err != nil {
		return nil, err
	}
	if token == nil {
		return nil, invalidToken()
	}
	if token.IsExpired(s.now()) {
		if _, err := s.deps.Store.Delete(ctx, key); err != nil {
			return nil, err
		}
		return nil, invalidToken()
	}
	if !isValidCode {
		switch token.FailedAttemptOutcome() {
		case models.AttemptsExhausted:
			_, err = s.deps.Store.Delete(ctx, key)
		case models.AttemptsDecremented:
			err = s.deps.Store.DecrementTries(ctx, key)
		case models.AttemptsUnlimited:
		}
		if err != nil {
			return nil, err
		}
		return nil, invalidToken()
	}
	deleted, err := s.deps.Store.Delete(ctx, key)
	if err != nil || len(deleted) == 0 {
		return nil, err
	}
	return deleted[0], nil
}

func (s *Service) hmac(value string) string {
	mac := hmac.New(sha256.New, []byte(s.deps.Config.AuthSecret))
	mac.Write([]byte(value))
	return hex.EncodeToString(mac.Sum(nil))
}

// HashEmail is the key a signup code is stored under: the email never reaches the key store.
func (s *Service) HashEmail(email string) string { return s.hmac(email) }

// IssueEmailSignupOTP returns a six-digit code for an email that has no account yet.
func (s *Service) IssueEmailSignupOTP(ctx context.Context, emailHash string) (string, error) {
	code, err := generateCode(models.CodeFormat{})
	if err != nil {
		return "", err
	}
	lifetime := s.deps.Config.SignupOTPLifetime
	otp := store.SignupOTP{TokenHash: s.hmac(code), TriesLeft: signupOTPTries, ExpiresAt: s.now().Add(lifetime)}
	if err := s.deps.SignupOTPs.Put(ctx, emailHash, otp, lifetime); err != nil {
		return "", err
	}
	return code, nil
}

// ConsumeEmailSignupOTP deletes the email's code when it matches; three wrong guesses delete it too.
func (s *Service) ConsumeEmailSignupOTP(ctx context.Context, email, code string) error {
	emailHash := s.hmac(email)
	return s.deps.SignupOTPs.WithLock(ctx, emailHash, func(ctx context.Context) error {
		computedHash := s.hmac(code)
		otp, err := s.deps.SignupOTPs.Find(ctx, emailHash)
		if err != nil {
			return err
		}
		if otp == nil {
			// Compared anyway, so a missing code takes as long as a wrong one.
			subtle.ConstantTimeCompare([]byte(computedHash), []byte(strings.Repeat("0", sha256.Size*2)))
			return invalidSignupOTP()
		}
		isValidCode := subtle.ConstantTimeCompare([]byte(computedHash), []byte(otp.TokenHash)) == 1
		now := s.now()
		if now.After(otp.ExpiresAt) {
			if err := s.deps.SignupOTPs.Delete(ctx, emailHash); err != nil {
				return err
			}
			return invalidSignupOTP()
		}
		if !isValidCode {
			otp.TriesLeft--
			if otp.TriesLeft <= 0 {
				err = s.deps.SignupOTPs.Delete(ctx, emailHash)
			} else {
				remaining := time.Duration(math.Ceil(otp.ExpiresAt.Sub(now).Seconds())) * time.Second
				err = s.deps.SignupOTPs.Put(ctx, emailHash, *otp, max(time.Second, remaining))
			}
			if err != nil {
				return err
			}
			return invalidSignupOTP()
		}
		return s.deps.SignupOTPs.Delete(ctx, emailHash)
	})
}
