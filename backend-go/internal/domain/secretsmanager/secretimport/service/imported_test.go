package service_test

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/service"
	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/store"
)

const otherProjectID = "project-2"

func (w *world) CanReadSecretValue(_, _, key string, _ []string) bool { return !w.hiddenKeys[key] }

func (w *world) FindManyByPath(_ context.Context, lookups []service.PathLookup) ([]*uuid.UUID, error) {
	out := make([]*uuid.UUID, len(lookups))
	for i, l := range lookups {
		for _, e := range w.envs {
			if f := w.folders[e.Slug+l.Path]; e.ID == l.EnvID && f != nil {
				out[i] = &f.ID
			}
		}
	}
	return out, nil
}

func (w *world) SharedSecrets(_ context.Context, folderIDs []uuid.UUID) ([]service.SharedSecret, error) {
	var out []service.SharedSecret
	for _, id := range folderIDs {
		out = append(out, w.secrets[id]...)
	}
	return out, nil
}

// projectCipher encrypts as "<projectId>:<plain>" so a test sees which project's key decrypted a value.
type projectCipher string

func (c projectCipher) Decrypt(cipherText []byte) ([]byte, error) {
	plain, ok := strings.CutPrefix(string(cipherText), string(c)+":")
	if !ok {
		return nil, fmt.Errorf("not encrypted for %s", c)
	}
	return []byte(plain), nil
}

func (w *world) ProjectDecrypter(_ context.Context, projectID string) (service.Decrypter, error) {
	return projectCipher(projectID), nil
}

func (w *world) SharingAllowed(context.Context, uuid.UUID) (bool, error)    { return w.sharing, nil }
func (w *world) PlanAllowsSharing(context.Context, uuid.UUID) (bool, error) { return w.plan, nil }
func (w *world) ProjectOrgID(_ context.Context, projectID string) (*uuid.UUID, error) {
	orgID, ok := w.orgs[projectID]
	if !ok {
		return nil, nil
	}
	return &orgID, nil
}

func (w *world) GrantedFolders(_ context.Context, target string, ids []uuid.UUID) (map[uuid.UUID]bool, error) {
	out := map[uuid.UUID]bool{}
	for _, id := range ids {
		if target == projectID && w.grants[id] {
			out[id] = true
		}
	}
	return out, nil
}

func (w *world) Load(_ context.Context, sizeKey string, load func(func(int) error) (int, error)) error {
	w.sizeKey = sizeKey
	n, err := load(func(n int) error { w.reported = max(w.reported, n); return nil })
	if err == nil {
		w.charged = n
	}
	return err
}

func (f *fixture) folder(env, path string) *service.Folder {
	if existing := f.w.folders[env+path]; existing != nil {
		return existing
	}
	folder := &service.Folder{ID: uuid.New(), Environment: *f.w.envs[env], Path: path}
	f.w.folders[env+path] = folder
	return folder
}

func (f *fixture) secret(folder *service.Folder, key, value string) {
	projectID := folder.Environment.ProjectID
	f.w.secrets[folder.ID] = append(f.w.secrets[folder.ID], service.SharedSecret{
		ID: uuid.New(), FolderID: folder.ID, Version: 1, Type: "shared", Key: key,
		EncryptedValue: []byte(projectID + ":" + value), EncryptedComment: []byte(projectID + ":note " + key),
	})
}

func (f *fixture) importInto(t *testing.T, into *service.Folder, from *service.Folder, position int) uuid.UUID {
	t.Helper()
	imp := models.New(models.NewInput{FolderID: into.ID, ImportEnv: from.Environment.ID, ImportPath: from.Path, Position: position})
	_, err := f.store.Create(t.Context(), imp)
	require.NoError(t, err)
	return imp.ID()
}

func (f *fixture) imported(t *testing.T) ([]service.ImportedFolder, error) {
	t.Helper()
	return f.svc.ImportedSecrets(t.Context(), actor, service.ImportedSecretsInput{ProjectID: projectID, Environment: "dev", Path: "/app"})
}

func keys(folder service.ImportedFolder) []string {
	out := []string{}
	for _, s := range folder.Secrets {
		out = append(out, s.Key+"="+s.Value)
	}
	return out
}

func TestImportedSecrets(t *testing.T) {
	t.Run("returns each import's secrets in import order", func(t *testing.T) {
		f := setup(t)
		app, shared, root := f.folder("dev", "/app"), f.folder("prod", "/shared"), f.folder("prod", "/")
		f.secret(shared, "A", "a")
		f.secret(shared, "B", "b")
		f.secret(root, "R", "r")
		f.importInto(t, app, shared, 1)
		f.importInto(t, app, root, 2)

		got, err := f.imported(t)
		require.NoError(t, err)
		require.Len(t, got, 2)
		require.Equal(t, "/shared", got[0].SecretPath)
		require.Equal(t, "prod", got[0].Environment.Slug)
		require.Equal(t, "Production", got[0].Environment.Name)
		require.Equal(t, shared.ID, *got[0].FolderID)
		require.Equal(t, []string{"A=a", "B=b"}, keys(got[0]))
		require.Equal(t, "note A", got[0].Secrets[0].Comment)
		require.Equal(t, "prod", got[0].Secrets[0].Environment)
		require.Equal(t, []string{"R=r"}, keys(got[1]))
		require.Equal(t, 3, f.w.reported)
		require.Equal(t, 3, f.w.charged)
		require.True(t, strings.HasPrefix(f.w.sizeKey, projectID+":"))
	})

	t.Run("a folder that does not exist has no imported secrets", func(t *testing.T) {
		f := setup(t)
		got, err := f.svc.ImportedSecrets(t.Context(), actor, service.ImportedSecretsInput{ProjectID: projectID, Environment: "dev", Path: "/missing"})
		require.NoError(t, err)
		require.Empty(t, got)
		require.Empty(t, f.w.sizeKey)
	})

	t.Run("requires read on secret imports before looking up the folder", func(t *testing.T) {
		f := setup(t)
		f.importInto(t, f.folder("dev", "/app"), f.folder("prod", "/shared"), 1)
		f.w.denied[service.ActionRead] = true
		_, err := f.imported(t)
		require.Equal(t, http.StatusForbidden, status(t, err))
		require.Empty(t, f.w.sizeKey)
	})

	t.Run("omits secrets whose value the actor cannot read", func(t *testing.T) {
		f := setup(t)
		shared := f.folder("prod", "/shared")
		f.secret(shared, "A", "a")
		f.secret(shared, "SECRET", "s")
		f.importInto(t, f.folder("dev", "/app"), shared, 1)
		f.w.hiddenKeys["SECRET"] = true

		got, err := f.imported(t)
		require.NoError(t, err)
		require.Equal(t, []string{"A=a"}, keys(got[0]))
	})

	t.Run("a nested import's secrets join its parent; deeper levels are dropped", func(t *testing.T) {
		f := setup(t)
		app, shared, root, other := f.folder("dev", "/app"), f.folder("prod", "/shared"), f.folder("prod", "/"), f.folder("dev", "/other")
		f.secret(shared, "A", "a")
		f.secret(root, "R", "r")
		f.secret(other, "O", "o")
		f.importInto(t, app, shared, 1)
		f.importInto(t, shared, root, 1)
		f.importInto(t, root, other, 1)

		got, err := f.imported(t)
		require.NoError(t, err)
		require.Len(t, got, 1)
		require.Equal(t, []string{"A=a", "R=r"}, keys(got[0]))
		require.Equal(t, 3, f.w.reported)
		require.Equal(t, 2, f.w.charged)
	})

	t.Run("a cycle is read once", func(t *testing.T) {
		f := setup(t)
		app, shared, root := f.folder("dev", "/app"), f.folder("prod", "/shared"), f.folder("prod", "/")
		f.secret(shared, "A", "a")
		f.secret(root, "R", "r")
		f.importInto(t, app, shared, 1)
		f.importInto(t, app, root, 2)
		f.importInto(t, shared, root, 1)
		f.importInto(t, root, shared, 1)

		got, err := f.imported(t)
		require.NoError(t, err)
		require.Len(t, got, 2)
		require.Equal(t, []string{"A=a"}, keys(got[0]))
		require.Equal(t, []string{"R=r"}, keys(got[1]))
	})

	t.Run("a reserved import reports the source it replicates", func(t *testing.T) {
		f := setup(t)
		app, shared := f.folder("dev", "/app"), f.folder("prod", "/shared")
		replication := f.importInto(t, app, shared, 1)
		rec := f.store.Record(replication)
		yes := true
		rec.IsReplication = &yes
		require.NoError(t, f.store.Put(rec))
		reservedFolder := f.folder("dev", "/app/"+models.ReplicationFolderPrefix+replication.String())
		f.secret(reservedFolder, "COPY", "c")
		reserved := models.New(models.NewInput{FolderID: app.ID, ImportEnv: app.Environment.ID, ImportPath: reservedFolder.Path, Position: 2}).Record()
		reserved.IsReserved = &yes
		require.NoError(t, f.store.Put(reserved))

		got, err := f.imported(t)
		require.NoError(t, err)
		require.Len(t, got, 1)
		require.Equal(t, "/shared", got[0].SecretPath)
		require.Equal(t, "prod", got[0].Environment.Slug)
		require.Equal(t, reservedFolder.ID, *got[0].FolderID)
		require.Equal(t, []string{"COPY=c"}, keys(got[0]))
	})

	t.Run("cross-project imports need sharing enabled and a folder grant", func(t *testing.T) {
		f := setup(t)
		vault := &service.Environment{ID: uuid.New(), ProjectID: otherProjectID, Name: "Vault", Slug: "vault"}
		f.w.envs["vault"] = vault
		f.store.AddSource(store.SourceEnv{ID: vault.ID, Slug: vault.Slug, Name: vault.Name, ProjectID: otherProjectID})
		app, source := f.folder("dev", "/app"), f.folder("vault", "/")
		f.secret(source, "X", "x")
		f.importInto(t, app, source, 1)

		got, err := f.imported(t)
		require.NoError(t, err)
		require.Empty(t, got, "sharing disabled")

		f.w.sharing = true
		got, err = f.imported(t)
		require.NoError(t, err)
		require.Empty(t, got, "no grant")

		f.w.grants[source.ID] = true
		got, err = f.imported(t)
		require.NoError(t, err)
		require.Len(t, got, 1)
		require.Equal(t, []string{"X=x"}, keys(got[0]), "decrypted with the source project's key")
	})
}

func TestListLeavesOutCrossProjectImportsWhenSharingIsDisabled(t *testing.T) {
	f := setup(t)
	vault := &service.Environment{ID: uuid.New(), ProjectID: otherProjectID, Name: "Vault", Slug: "vault"}
	f.w.envs["vault"] = vault
	f.store.AddSource(store.SourceEnv{ID: vault.ID, Slug: vault.Slug, Name: vault.Name, ProjectID: otherProjectID})
	app := f.folder("dev", "/app")
	f.importInto(t, app, f.folder("prod", "/shared"), 1)
	f.importInto(t, app, f.folder("vault", "/"), 2)

	require.Equal(t, []string{"/shared"}, f.paths(t))
	f.w.sharing = true
	require.Equal(t, []string{"/shared", "/"}, f.paths(t), "a revoked import is still listed")
}

func TestCreate_CrossProjectImport(t *testing.T) {
	f := setup(t)
	vault := &service.Environment{ID: uuid.New(), ProjectID: otherProjectID, Name: "Vault", Slug: "vault"}
	f.w.envs["vault"] = vault
	f.store.AddSource(store.SourceEnv{ID: vault.ID, Slug: vault.Slug, Name: vault.Name, ProjectID: otherProjectID})
	source := f.folder("vault", "/")
	in := service.CreateInput{
		ProjectID: projectID, Environment: "dev", Path: "/app",
		SourceProjectID: otherProjectID, SourceEnvironment: "vault", SourcePath: "/",
	}
	refused := func(want int, msg string) {
		t.Helper()
		_, err := f.svc.Create(t.Context(), actor, in)
		require.Equal(t, want, status(t, err))
		require.ErrorContains(t, err, msg)
		require.Empty(t, f.paths(t))
	}

	refused(http.StatusForbidden, "Cross-project secret sharing is not enabled for this organization")
	f.w.plan = true
	refused(http.StatusForbidden, "Cross-project secret sharing is not enabled for this organization")
	f.w.sharing = true
	refused(http.StatusNotFound, "Source project not found")
	f.w.orgs = map[string]uuid.UUID{otherProjectID: uuid.New()}
	refused(http.StatusNotFound, "Source project not found")
	f.w.orgs[otherProjectID] = actor.OrgID
	refused(http.StatusForbidden, "No project grant found allowing this cross-project import")
	f.w.grants[source.ID] = true
	f.w.denied["describe"] = true

	in.IsReplication = true
	refused(http.StatusBadRequest, "Replication is not supported for cross-project imports")
	in.IsReplication = false

	created, err := f.svc.Create(t.Context(), actor, in)
	require.NoError(t, err, "the source project's grant replaces the describe check")
	require.Equal(t, "vault", created.Source.Slug)
	require.Equal(t, []string{"/"}, f.paths(t))
}
