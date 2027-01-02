// Package usagereporttest holds the in-memory usage store and the contract both stores meet.
package usagereporttest

import (
	"context"
	"slices"
	"sync"

	"github.com/infisical/api/internal/domain/platform/usagereport/models"
)

// FakeUser is a user as the usage counts see one.
type FakeUser struct {
	AuthMethods []string
	SuperAdmin  bool
	Ghost       bool
}

// FakeStore counts the users it was given; every other count is set directly on Other.
type FakeStore struct {
	mu    sync.Mutex
	users []FakeUser
	// Other supplies the counts that are not derived from users.
	Other models.Usage
	Err   error
}

func NewFakeStore() *FakeStore { return &FakeStore{} }

func (f *FakeStore) AddUser(user FakeUser) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.users = append(f.users, user)
}

func (f *FakeStore) Usage(context.Context) (*models.Usage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.Err != nil {
		return nil, f.Err
	}
	usage := f.Other
	usage.TotalUsers, usage.AdminUsers, usage.UsersByAuthMethod = 0, 0, nil
	for _, user := range f.users {
		if user.Ghost {
			continue
		}
		usage.TotalUsers++
		if user.SuperAdmin {
			usage.AdminUsers++
		}
		for _, method := range user.AuthMethods {
			at := slices.IndexFunc(usage.UsersByAuthMethod, func(count models.Count) bool { return count.Name == method })
			if at < 0 {
				usage.UsersByAuthMethod = append(usage.UsersByAuthMethod, models.Count{Name: method})
				at = len(usage.UsersByAuthMethod) - 1
			}
			usage.UsersByAuthMethod[at].Count++
		}
	}
	return &usage, nil
}
