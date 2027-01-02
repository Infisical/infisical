// Package models holds secret imports: a folder reading the secrets of another folder, ordered by
// position. A replication import also owns a reserved import of the folder its secrets are copied to.
package models

import (
	"path"
	"strings"
	"time"

	"github.com/google/uuid"
)

// ReplicationFolderPrefix names the reserved folder a replication import copies secrets into.
const ReplicationFolderPrefix = "__reserve_replication_"

// Record is the stored import.
type Record struct {
	ID                   uuid.UUID
	Version              *int
	ImportPath           string
	ImportEnv            uuid.UUID
	Position             int
	CreatedAt            time.Time
	UpdatedAt            time.Time
	FolderID             uuid.UUID
	IsReplication        *bool
	IsReplicationSuccess *bool
	ReplicationStatus    *string
	LastReplicated       *time.Time
	IsReserved           *bool
}

type Import struct {
	rec Record
}

type NewInput struct {
	FolderID   uuid.UUID
	ImportEnv  uuid.UUID
	ImportPath string
	Position   int
}

// New is a direct import placed at Position.
func New(in NewInput) *Import {
	version := 1
	no := false
	return &Import{rec: Record{
		ID: uuid.New(), Version: &version, ImportPath: in.ImportPath, ImportEnv: in.ImportEnv,
		Position: in.Position, FolderID: in.FolderID, IsReplication: &no, IsReserved: &no,
	}}
}

func Restore(rec Record) *Import { return &Import{rec: rec} }

func (i *Import) Record() Record       { return i.rec }
func (i *Import) ID() uuid.UUID        { return i.rec.ID }
func (i *Import) FolderID() uuid.UUID  { return i.rec.FolderID }
func (i *Import) ImportEnv() uuid.UUID { return i.rec.ImportEnv }
func (i *Import) ImportPath() string   { return i.rec.ImportPath }
func (i *Import) Position() int        { return i.rec.Position }
func (i *Import) IsReplication() bool  { return i.rec.IsReplication != nil && *i.rec.IsReplication }
func (i *Import) IsReserved() bool     { return i.rec.IsReserved != nil && *i.rec.IsReserved }

// ReadsFrom reports whether the import reads the folder at sourcePath in sourceEnv. Stored paths
// may predate canonicalization.
func (i *Import) ReadsFrom(sourceEnv uuid.UUID, sourcePath string) bool {
	return i.rec.ImportEnv == sourceEnv && CanonicalPath(i.rec.ImportPath) == CanonicalPath(sourcePath)
}

// Duplicates reports whether the import already covers a new import of the same kind from the source.
func (i *Import) Duplicates(sourceEnv uuid.UUID, sourcePath string, replication bool) bool {
	return !i.IsReserved() && i.IsReplication() == replication && i.ReadsFrom(sourceEnv, sourcePath)
}

// PointTo changes the source of the import.
func (i *Import) PointTo(env uuid.UUID, importPath string) {
	i.rec.ImportEnv = env
	i.rec.ImportPath = importPath
}

// MoveTo sets the position of the import.
func (i *Import) MoveTo(position int) { i.rec.Position = position }

// ReplicationFolderPath is where a replication import in folderPath copies its secrets.
func (i *Import) ReplicationFolderPath(folderPath string) string {
	return path.Join(folderPath, ReplicationFolderPrefix+i.rec.ID.String())
}

// CanonicalPath is canonicalizeSecretPath: a leading slash, no trailing slash, no empty segments.
func CanonicalPath(p string) string {
	var segments []string
	for _, s := range strings.Split(p, "/") {
		if s != "" {
			segments = append(segments, s)
		}
	}
	return "/" + strings.Join(segments, "/")
}
