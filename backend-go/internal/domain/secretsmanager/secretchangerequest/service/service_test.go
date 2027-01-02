package service_test

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/service"
	secretchangerequesttest "github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type checker struct{ readAll bool }

func (c checker) CanReadSecretApprovalRequests() bool { return c.readAll }

type permissions struct {
	checker checker
	err     error
}

func (p permissions) Resolve(context.Context, *auth.Identity, string) (service.Checker, error) {
	return p.checker, p.err
}

const projectID = "proj"

func setup(t *testing.T, perms permissions) (*service.Service, string, string) {
	t.Helper()
	fake := secretchangerequesttest.NewFakeStore()
	jane, john := uuid.NewString(), uuid.NewString()
	for _, r := range []secretchangerequesttest.Request{
		{ID: "1", ProjectID: projectID, PolicyID: "a", RequesterID: jane, Status: models.StatusOpen},
		{ID: "2", ProjectID: projectID, PolicyID: "b", RequesterID: john, Status: models.StatusOpen},
		{ID: "3", ProjectID: projectID, PolicyID: "b", RequesterID: john, Status: models.StatusClosed, ApproverIDs: []string{jane}},
	} {
		if err := fake.Seed(t.Context(), r); err != nil {
			t.Fatal(err)
		}
	}
	return service.New(t.Context(), nil, &service.Deps{Store: fake, Permissions: perms}), jane, john
}

func user(id string) *auth.Identity {
	return &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.MustParse(id)}
}

func TestCount(t *testing.T) {
	t.Run("a reader of all requests counts every request", func(t *testing.T) {
		svc, jane, _ := setup(t, permissions{checker: checker{readAll: true}})
		got, err := svc.Count(t.Context(), user(jane), projectID, nil)
		if err != nil || *got != (models.Counts{Open: 2, Closed: 1}) {
			t.Fatalf("got %+v, %v", got, err)
		}
	})
	t.Run("other actors count requests they made or can approve", func(t *testing.T) {
		svc, jane, _ := setup(t, permissions{})
		got, err := svc.Count(t.Context(), user(jane), projectID, nil)
		if err != nil || *got != (models.Counts{Open: 1, Closed: 1}) {
			t.Fatalf("got %+v, %v", got, err)
		}
	})
	t.Run("policy filter", func(t *testing.T) {
		svc, _, john := setup(t, permissions{})
		policy := "b"
		got, err := svc.Count(t.Context(), user(john), projectID, &policy)
		if err != nil || *got != (models.Counts{Open: 1, Closed: 1}) {
			t.Fatalf("got %+v, %v", got, err)
		}
	})
	t.Run("service tokens are rejected", func(t *testing.T) {
		svc, _, _ := setup(t, permissions{checker: checker{readAll: true}})
		_, err := svc.Count(t.Context(), &auth.Identity{Actor: auth.ActorTypeService, ActorID: uuid.New()}, projectID, nil)
		var e *errutil.Error
		if !errors.As(err, &e) || e.Message != "Cannot use service token" {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("a permission failure is returned", func(t *testing.T) {
		denied := errutil.Forbidden("no access")
		svc, jane, _ := setup(t, permissions{err: denied})
		if _, err := svc.Count(t.Context(), user(jane), projectID, nil); !errors.Is(err, denied) {
			t.Fatalf("err = %v", err)
		}
	})
}
