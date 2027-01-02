package kmiptest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmip/models"
	"github.com/infisical/api/internal/domain/kms/kmip/store"
)

// RunStoreContract is the behaviour every store.Store must have. newProject returns a project the
// store can attach clients to and the organization that owns it.
func RunStoreContract(t *testing.T, s store.Store, newProject func(t *testing.T) (projectID string, orgID uuid.UUID)) {
	t.Helper()
	ctx := t.Context()
	create := func(t *testing.T, projectID, name string) *models.Client {
		t.Helper()
		client, err := s.CreateClient(ctx, &models.Client{Name: name, ProjectID: projectID, Permissions: []models.Permission{models.PermissionGet}})
		if err != nil {
			t.Fatal(err)
		}
		return client
	}

	t.Run("client create, find, update, delete", func(t *testing.T) {
		projectID, orgID := newProject(t)
		client := create(t, projectID, "alpha")
		if client.ID == uuid.Nil || client.Description != nil || !client.May(models.PermissionGet) || client.May(models.PermissionCreate) {
			t.Fatalf("created: %+v", client)
		}
		found, err := s.FindClient(ctx, client.ID)
		if err != nil || found == nil || found.Name != "alpha" {
			t.Fatalf("FindClient: %+v %v", found, err)
		}
		inProject, err := s.FindClientInProject(ctx, projectID, client.ID)
		if err != nil || inProject == nil || inProject.OrgID != orgID {
			t.Fatalf("FindClientInProject: %+v %v", inProject, err)
		}
		otherProject, _ := newProject(t)
		if missing, err := s.FindClientInProject(ctx, otherProject, client.ID); err != nil || missing != nil {
			t.Fatalf("client must not be found through another project: %+v %v", missing, err)
		}

		description := "described"
		updated, err := s.UpdateClient(ctx, client.ID, store.ClientChanges{Name: "beta", Description: &description, Permissions: []models.Permission{models.PermissionCreate}})
		if err != nil || updated.Name != "beta" || *updated.Description != "described" || !updated.May(models.PermissionCreate) || updated.May(models.PermissionGet) {
			t.Fatalf("UpdateClient: %+v %v", updated, err)
		}
		kept, err := s.UpdateClient(ctx, client.ID, store.ClientChanges{Name: "beta", Permissions: []models.Permission{}})
		if err != nil || kept.Description == nil || *kept.Description != "described" || len(kept.Permissions) != 0 {
			t.Fatalf("a nil description must keep the stored one: %+v %v", kept, err)
		}
		if none, err := s.UpdateClient(ctx, uuid.New(), store.ClientChanges{Name: "x"}); err != nil || none != nil {
			t.Fatalf("update of a missing client: %+v %v", none, err)
		}

		deleted, err := s.DeleteClient(ctx, client.ID)
		if err != nil || deleted == nil || deleted.ID != client.ID {
			t.Fatalf("DeleteClient: %+v %v", deleted, err)
		}
		if gone, err := s.FindClient(ctx, client.ID); err != nil || gone != nil {
			t.Fatalf("client still present: %+v %v", gone, err)
		}
		if again, err := s.DeleteClient(ctx, client.ID); err != nil || again != nil {
			t.Fatalf("second delete: %+v %v", again, err)
		}
	})

	t.Run("client list pages, sorts and searches", func(t *testing.T) {
		projectID, _ := newProject(t)
		for _, name := range []string{"bravo", "alpha", "charlie_1", "charlieX1"} {
			create(t, projectID, name)
		}
		names := func(clients []*models.Client) []string {
			out := make([]string, len(clients))
			for i, c := range clients {
				out[i] = c.Name
			}
			return out
		}
		page, total, err := s.ListClients(ctx, models.ClientListQuery{ProjectID: projectID, Limit: 2})
		if err != nil || total != 4 || len(page) != 2 || page[0].Name != "alpha" || page[1].Name != "bravo" {
			t.Fatalf("first page: %v %d %v", names(page), total, err)
		}
		page, total, err = s.ListClients(ctx, models.ClientListQuery{ProjectID: projectID, Limit: 2, Offset: 10})
		if err != nil || total != 4 || len(page) != 0 {
			t.Fatalf("a page past the end keeps the total: %v %d %v", names(page), total, err)
		}
		page, total, err = s.ListClients(ctx, models.ClientListQuery{ProjectID: projectID, Descending: true})
		if err != nil || total != 4 || len(page) != 4 || page[3].Name != "alpha" {
			t.Fatalf("descending without a limit: %v %d %v", names(page), total, err)
		}
		page, total, err = s.ListClients(ctx, models.ClientListQuery{ProjectID: projectID, Search: "CHARLIE_", Limit: 10})
		if err != nil || total != 1 || page[0].Name != "charlie_1" {
			t.Fatalf("search is case-insensitive and treats _ literally: %v %d %v", names(page), total, err)
		}
		otherProject, _ := newProject(t)
		page, total, err = s.ListClients(ctx, models.ClientListQuery{ProjectID: otherProject, Limit: 10})
		if err != nil || total != 0 || len(page) != 0 {
			t.Fatalf("other project: %v %d %v", names(page), total, err)
		}
	})

	t.Run("client certificates are found by any serial spelling", func(t *testing.T) {
		projectID, _ := newProject(t)
		client := create(t, projectID, "with-cert")
		serial, err := models.NewSerialNumber()
		if err != nil {
			t.Fatal(err)
		}
		now := time.Now().UTC().Truncate(time.Second)
		if err := s.CreateClientCertificate(ctx, &models.ClientCertificate{
			ClientID: client.ID, SerialNumber: serial, KeyAlgorithm: models.RSA2048, IssuedAt: now, Expiration: now.Add(time.Hour),
		}); err != nil {
			t.Fatal(err)
		}
		found, err := s.FindClientCertificateBySerials(ctx, []string{"nope", serial})
		if err != nil || found == nil || !found.IssuedTo(client.ID) || found.KeyAlgorithm != models.RSA2048 || !found.Expiration.Equal(now.Add(time.Hour)) {
			t.Fatalf("FindClientCertificateBySerials: %+v %v", found, err)
		}
		if none, err := s.FindClientCertificateBySerials(ctx, []string{"nope"}); err != nil || none != nil {
			t.Fatalf("unknown serial: %+v %v", none, err)
		}
		if none, err := s.FindClientCertificateBySerials(ctx, nil); err != nil || none != nil {
			t.Fatalf("no serials: %+v %v", none, err)
		}
	})

	t.Run("org config and server certificates are scoped to their organization", func(t *testing.T) {
		_, orgID := newProject(t)
		_, otherOrg := newProject(t)
		if none, err := s.FindOrgConfig(ctx, orgID); err != nil || none != nil {
			t.Fatalf("config before init: %+v %v", none, err)
		}
		now := time.Now().UTC().Truncate(time.Second)
		blob := []byte{1, 2, 3}
		created, err := s.CreateOrgConfig(ctx, &models.OrgConfig{
			OrgID: orgID, CAKeyAlgorithm: models.RSA2048,
			RootCAIssuedAt: now, RootCAExpiration: now.Add(time.Hour), RootCASerialNumber: "root",
			EncryptedRootCACertificate: blob, EncryptedRootCAPrivateKey: blob,
			ServerCAIssuedAt: now, ServerCAExpiration: now.Add(time.Hour), ServerCASerialNumber: "server",
			EncryptedServerCACertificate: blob, EncryptedServerCAChain: blob, EncryptedServerCAPrivateKey: blob,
			ClientCAIssuedAt: now, ClientCAExpiration: now.Add(time.Hour), ClientCASerialNumber: "client",
			EncryptedClientCACertificate: blob, EncryptedClientCAChain: []byte("chain"), EncryptedClientCAPrivateKey: blob,
		})
		if err != nil || created.ID == uuid.Nil {
			t.Fatalf("CreateOrgConfig: %+v %v", created, err)
		}
		config, err := s.FindOrgConfig(ctx, orgID)
		if err != nil || config == nil || config.CAKeyAlgorithm != models.RSA2048 || config.ServerCASerialNumber != "server" ||
			config.ClientCASerialNumber != "client" || string(config.EncryptedClientCAChain) != "chain" || !config.RootCAIssuedAt.Equal(now) {
			t.Fatalf("FindOrgConfig: %+v %v", config, err)
		}
		if none, err := s.FindOrgConfig(ctx, otherOrg); err != nil || none != nil {
			t.Fatalf("other org config: %+v %v", none, err)
		}

		serial, err := models.NewSerialNumber()
		if err != nil {
			t.Fatal(err)
		}
		if err := s.CreateServerCertificate(ctx, &models.ServerCertificate{
			OrgID: orgID, CommonName: "kmip-server", AltNames: "localhost", SerialNumber: serial, KeyAlgorithm: models.ECDSAP256,
			IssuedAt: now, Expiration: now.Add(time.Hour), EncryptedCertificate: blob, EncryptedChain: blob,
		}); err != nil {
			t.Fatal(err)
		}
		found, err := s.FindServerCertificateBySerials(ctx, orgID, []string{serial})
		if err != nil || found == nil || found.CommonName != "kmip-server" || found.AltNames != "localhost" || found.KeyAlgorithm != models.ECDSAP256 {
			t.Fatalf("FindServerCertificateBySerials: %+v %v", found, err)
		}
		if none, err := s.FindServerCertificateBySerials(ctx, otherOrg, []string{serial}); err != nil || none != nil {
			t.Fatalf("server certificate must not be found through another org: %+v %v", none, err)
		}
	})
}
