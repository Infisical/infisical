package service_test

import (
	"context"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/instancedeployment/service"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeAws struct {
	mu      sync.Mutex
	calls   []*service.AwsCredentials
	answer  service.AwsAccountLookup
	release chan struct{}
}

func (f *fakeAws) LookupAccount(_ context.Context, credentials *service.AwsCredentials) service.AwsAccountLookup {
	f.mu.Lock()
	f.calls = append(f.calls, credentials)
	answer, release := f.answer, f.release
	f.mu.Unlock()
	if release != nil {
		<-release
	}
	return answer
}

func (f *fakeAws) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func (f *fakeAws) answerWith(answer service.AwsAccountLookup) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.answer = answer
}

type harness struct {
	aws *fakeAws
	now time.Time
	svc *service.Service
}

func newHarness(t *testing.T, answer service.AwsAccountLookup) *harness {
	h := &harness{aws: &fakeAws{answer: answer}, now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	h.svc = service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		AwsIdentity: h.aws, Now: func() time.Time { return h.now },
	})
	return h
}

func TestAwsAccountID(t *testing.T) {
	found := service.AwsAccountLookup{Status: service.AwsAccountFound, AccountID: "123456789012"}
	keys := &service.AwsCredentials{AccessKeyID: "AKIA", SecretAccessKey: "shh"}

	t.Run("a found account is remembered for good", func(t *testing.T) {
		h := newHarness(t, found)

		first, err := h.svc.AwsAccountID(t.Context(), nil)
		require.NoError(t, err)
		require.Equal(t, "123456789012", *first)
		h.now = h.now.Add(24 * time.Hour)
		second, err := h.svc.AwsAccountID(t.Context(), nil)
		require.NoError(t, err)
		require.Equal(t, "123456789012", *second)
		require.Equal(t, 1, h.aws.callCount())
	})

	t.Run("no AWS identity is null and checked again after five minutes", func(t *testing.T) {
		h := newHarness(t, service.AwsAccountLookup{Status: service.AwsAccountNoCredentials})

		accountID, err := h.svc.AwsAccountID(t.Context(), nil)
		require.NoError(t, err)
		require.Nil(t, accountID)
		h.now = h.now.Add(4 * time.Minute)
		_, _ = h.svc.AwsAccountID(t.Context(), nil)
		require.Equal(t, 1, h.aws.callCount())

		h.now = h.now.Add(time.Minute)
		h.aws.answerWith(found)
		accountID, err = h.svc.AwsAccountID(t.Context(), nil)
		require.NoError(t, err)
		require.Equal(t, "123456789012", *accountID)
		require.Equal(t, 2, h.aws.callCount())
	})

	t.Run("a failed lookup is an error and is not remembered", func(t *testing.T) {
		h := newHarness(t, service.AwsAccountLookup{Status: service.AwsAccountFailed})

		_, err := h.svc.AwsAccountID(t.Context(), nil)
		var apiErr *errutil.Error
		require.ErrorAs(t, err, &apiErr)
		require.Equal(t, 504, apiErr.Status)
		require.Equal(t, "GatewayTimeoutError", apiErr.Name)
		require.Contains(t, apiErr.Message, "Infisical couldn't read its AWS account ID from AWS STS.")

		h.aws.answerWith(found)
		accountID, err := h.svc.AwsAccountID(t.Context(), nil)
		require.NoError(t, err)
		require.Equal(t, "123456789012", *accountID)
	})

	t.Run("changed access keys are looked up again", func(t *testing.T) {
		h := newHarness(t, found)

		_, err := h.svc.AwsAccountID(t.Context(), nil)
		require.NoError(t, err)
		_, err = h.svc.AwsAccountID(t.Context(), keys)
		require.NoError(t, err)
		require.Equal(t, 2, h.aws.callCount())
		require.Equal(t, keys, h.aws.calls[1])
	})

	t.Run("concurrent requests share one lookup", func(t *testing.T) {
		h := newHarness(t, found)
		h.aws.release = make(chan struct{})

		var wg sync.WaitGroup
		results := make([]*string, 5)
		for i := range results {
			wg.Go(func() { results[i], _ = h.svc.AwsAccountID(t.Context(), nil) })
		}
		require.Eventually(t, func() bool { return h.aws.callCount() == 1 }, time.Second, time.Millisecond)
		close(h.aws.release)
		wg.Wait()
		for _, result := range results {
			require.Equal(t, "123456789012", *result)
		}
		require.Equal(t, 1, h.aws.callCount())
	})

	t.Run("a test server never calls AWS", func(t *testing.T) {
		aws := &fakeAws{answer: found}
		svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{AwsIdentity: aws, Now: time.Now, IsTestMode: true})

		accountID, err := svc.AwsAccountID(t.Context(), nil)
		require.NoError(t, err)
		require.Nil(t, accountID)
		require.Zero(t, aws.callCount())
	})
}
