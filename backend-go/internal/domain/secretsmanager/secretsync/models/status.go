package models

// Status is the state of a sync, import or remove job.
type Status string

const (
	StatusPending   Status = "pending"
	StatusRunning   Status = "running"
	StatusSucceeded Status = "succeeded"
	StatusFailed    Status = "failed"
)

// InitialSyncBehavior decides what the first sync does with secrets already at the destination.
type InitialSyncBehavior string

const (
	InitialSyncOverwriteDestination        InitialSyncBehavior = "overwrite-destination"
	InitialSyncImportPrioritizeSource      InitialSyncBehavior = "import-prioritize-source"
	InitialSyncImportPrioritizeDestination InitialSyncBehavior = "import-prioritize-destination"
)

// ImportBehavior decides which side wins when an imported secret exists in both places.
type ImportBehavior string

const (
	ImportPrioritizeSource      ImportBehavior = "prioritize-source"
	ImportPrioritizeDestination ImportBehavior = "prioritize-destination"
)
