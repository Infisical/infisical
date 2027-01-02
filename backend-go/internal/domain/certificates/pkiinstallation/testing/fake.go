// Package testing holds the in-memory installation store and the contract both stores must pass.
package testing

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiinstallation/models"
	"github.com/infisical/api/internal/domain/certificates/pkiinstallation/store"
	"github.com/infisical/api/internal/platform/errutil"
)

type discoveryLink struct {
	InstallationID uuid.UUID
	DiscoveryID    uuid.UUID
	Name           string
	LastScannedAt  time.Time
}

type certificateLink struct {
	InstallationID uuid.UUID
	models.LinkedCertificate
}

type FakeStore struct {
	mu            sync.Mutex
	installations map[uuid.UUID]models.Installation
	credentials   map[uuid.UUID][]byte
	certificates  []certificateLink
	discoveries   []discoveryLink
}

func NewFakeStore() *FakeStore {
	return &FakeStore{installations: map[uuid.UUID]models.Installation{}, credentials: map[uuid.UUID][]byte{}}
}

func (f *FakeStore) AddInstallation(in models.Installation, credentials []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	in.HasKeystorePassword = credentials != nil
	f.installations[in.ID] = in
	if credentials != nil {
		f.credentials[in.ID] = credentials
	}
}

func (f *FakeStore) AddCertificate(installationID uuid.UUID, c models.LinkedCertificate) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.certificates = append(f.certificates, certificateLink{installationID, c})
}

func (f *FakeStore) AddDiscovery(installationID, discoveryID uuid.UUID, name string, lastScannedAt time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.discoveries = append(f.discoveries, discoveryLink{installationID, discoveryID, name, lastScannedAt})
}

// Credentials returns the stored encrypted password, nil when none is saved.
func (f *FakeStore) Credentials(id uuid.UUID) []byte {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.credentials[id]
}

var searchedLocationDetails = []string{"hostname", "ipAddress", "hostIdentifier", "filePath", "clusterName", "namespace", "secretName"}

func (f *FakeStore) matches(in models.Installation, filter store.ListFilter) bool {
	if in.ProjectID != filter.ProjectID {
		return false
	}
	if filter.DiscoveryID != nil && !slices.ContainsFunc(f.discoveries, func(d discoveryLink) bool {
		return d.InstallationID == in.ID && d.DiscoveryID == *filter.DiscoveryID
	}) {
		return false
	}
	if filter.CertificateID != nil && !slices.ContainsFunc(f.certificates, func(c certificateLink) bool {
		return c.InstallationID == in.ID && c.CertificateID == *filter.CertificateID
	}) {
		return false
	}
	if filter.Search == "" {
		return true
	}
	needle := strings.ToLower(filter.Search)
	if in.Name != nil && strings.Contains(strings.ToLower(*in.Name), needle) {
		return true
	}
	for _, field := range searchedLocationDetails {
		if v := detail(in, field); v != "" && strings.Contains(strings.ToLower(v), needle) {
			return true
		}
	}
	return false
}

func detail(in models.Installation, key string) string {
	var details map[string]any
	if err := json.Unmarshal(in.LocationDetails, &details); err != nil {
		return ""
	}
	v, _ := details[key].(string)
	return v
}

func (f *FakeStore) linksOf(id uuid.UUID) []certificateLink {
	var out []certificateLink
	for _, c := range f.certificates {
		if c.InstallationID == id {
			out = append(out, c)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].LastSeenAt.After(out[j].LastSeenAt) })
	return out
}

func (f *FakeStore) discoveryName(id uuid.UUID) *string {
	var latest *discoveryLink
	for i, d := range f.discoveries {
		if d.InstallationID == id && (latest == nil || d.LastScannedAt.After(latest.LastScannedAt)) {
			latest = &f.discoveries[i]
		}
	}
	if latest == nil {
		return nil
	}
	name := latest.Name
	return &name
}

func (f *FakeStore) List(_ context.Context, filter store.ListFilter, offset, limit int) ([]*models.Listed, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*models.Listed
	for _, in := range f.installations {
		if !f.matches(in, filter) {
			continue
		}
		links := f.linksOf(in.ID)
		listed := &models.Listed{Installation: in, CertificatesCount: len(links), DiscoveryName: f.discoveryName(in.ID)}
		if len(links) > 0 {
			listed.PrimaryCertName = links[0].CommonName
		}
		out = append(out, listed)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].LastSeenAt.After(out[j].LastSeenAt) })
	offset = min(offset, len(out))
	return out[offset:min(offset+limit, len(out))], nil
}

func (f *FakeStore) Count(_ context.Context, filter store.ListFilter) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, in := range f.installations {
		if f.matches(in, filter) {
			count++
		}
	}
	return count, nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Installation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	in, ok := f.installations[id]
	if !ok {
		return nil, nil
	}
	return &in, nil
}

func (f *FakeStore) FindDetail(_ context.Context, id uuid.UUID) (*models.Detail, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	in, ok := f.installations[id]
	if !ok {
		return nil, nil
	}
	detail := &models.Detail{Installation: in, DiscoveryName: f.discoveryName(id), Certificates: []models.LinkedCertificate{}}
	for _, c := range f.linksOf(id) {
		detail.Certificates = append(detail.Certificates, c.LinkedCertificate)
	}
	return detail, nil
}

func (f *FakeStore) Update(_ context.Context, id uuid.UUID, update store.Update) (*models.Installation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if update.Name == nil && !update.SetCredentials {
		return nil, errutil.DatabaseErr("Failed to execute db ops").WithErr(errors.New("empty update"))
	}
	in, ok := f.installations[id]
	if !ok {
		return nil, errutil.NotFound("Installation with ID '%s' not found", id)
	}
	if update.Name != nil {
		name := *update.Name
		in.Name = &name
	}
	if update.SetCredentials {
		if update.Credentials == nil {
			delete(f.credentials, id)
		} else {
			f.credentials[id] = update.Credentials
		}
		in.HasKeystorePassword = update.Credentials != nil
	}
	in.UpdatedAt = time.Now()
	f.installations[id] = in
	return &in, nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.installations, id)
	delete(f.credentials, id)
	f.certificates = slices.DeleteFunc(f.certificates, func(c certificateLink) bool { return c.InstallationID == id })
	f.discoveries = slices.DeleteFunc(f.discoveries, func(d discoveryLink) bool { return d.InstallationID == id })
	return nil
}
