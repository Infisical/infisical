package models

import "strings"

// ReplicationFolderPrefix names the reserved folder a replication import copies secrets into; the
// rest of the name is the import's ID.
const ReplicationFolderPrefix = "__reserve_replication_"

// maxFolderDepth guards path building against a parent cycle in corrupt data.
const maxFolderDepth = 100

// Folder is a project folder as the read resolver needs it.
type Folder struct {
	ID          string
	ParentID    *string
	EnvID       string
	Environment string
	Name        string
	IsReserved  bool
}

// ReplicationImportID is the import a reserved replication folder belongs to.
func (f Folder) ReplicationImportID() (string, bool) {
	if !f.IsReserved || !strings.HasPrefix(f.Name, ReplicationFolderPrefix) {
		return "", false
	}
	return strings.TrimPrefix(f.Name, ReplicationFolderPrefix), true
}

// FolderTree indexes a project's folders by ID and by environment and path.
type FolderTree struct {
	folders []Folder
	byID    map[string]Folder
	paths   map[string]string
	byKey   map[string]string
}

// NewFolderTree indexes folders, which must all belong to one project.
func NewFolderTree(folders []Folder) *FolderTree {
	t := &FolderTree{folders: folders, byID: map[string]Folder{}, paths: map[string]string{}, byKey: map[string]string{}}
	for _, folder := range folders {
		t.byID[folder.ID] = folder
	}
	for _, folder := range folders {
		t.byKey[LocationKey(folder.Environment, t.PathOf(folder.ID))] = folder.ID
	}
	return t
}

// Folders returns every folder in the tree.
func (t *FolderTree) Folders() []Folder { return t.folders }

// PathOf is the folder's secret path; an orphaned folder hangs off the root.
func (t *FolderTree) PathOf(folderID string) string {
	if path, ok := t.paths[folderID]; ok {
		return path
	}
	folder := t.byID[folderID]
	if folder.ParentID == nil {
		t.paths[folderID] = "/"
		return "/"
	}
	names := []string{folder.Name}
	for depth := 0; depth < maxFolderDepth; depth++ {
		parent, ok := t.byID[*folder.ParentID]
		if !ok || parent.ParentID == nil {
			break
		}
		names = append(names, parent.Name)
		folder = parent
	}
	var b strings.Builder
	for i := len(names) - 1; i >= 0; i-- {
		b.WriteString("/" + names[i])
	}
	t.paths[folderID] = b.String()
	return t.paths[folderID]
}

// FolderAt finds the folder at an environment and path.
func (t *FolderTree) FolderAt(environment, secretPath string) (string, bool) {
	id, ok := t.byKey[LocationKey(environment, secretPath)]
	return id, ok
}

// Subtree is the folder and every unreserved folder below it in the same environment.
func (t *FolderTree) Subtree(folderID string) []string {
	root := t.byID[folderID]
	prefix := t.PathOf(folderID)
	if prefix != "/" {
		prefix += "/"
	}
	var ids []string
	for _, folder := range t.folders {
		if folder.EnvID != root.EnvID || folder.IsReserved {
			continue
		}
		if folder.ID == folderID || strings.HasPrefix(t.PathOf(folder.ID), prefix) {
			ids = append(ids, folder.ID)
		}
	}
	return ids
}
