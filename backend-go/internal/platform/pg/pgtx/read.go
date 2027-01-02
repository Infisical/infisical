package pgtx

import "context"

// FindOnReplicaThenPrimary looks a row up on the replica and, on a miss, once more on the primary,
// so a row written a moment ago is found despite replica lag. find returns (nil, nil) for a missing
// row. Passing Primary reads the primary only. The result is nil when both miss; the service turns
// that into its not-found error.
func FindOnReplicaThenPrimary[T any](ctx context.Context, from ReadFrom, find func(ctx context.Context, from ReadFrom) (*T, error)) (*T, error) {
	found, err := find(ctx, from)
	if err != nil || found != nil || from == Primary {
		return found, err
	}
	return find(ctx, Primary)
}
