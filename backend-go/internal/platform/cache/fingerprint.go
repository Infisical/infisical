package cache

import (
	"context"
	"encoding/json"
	"time"
)

// LookupResult is how a fingerprinted read was answered, for metrics.
type LookupResult string

const (
	// ResultMarkerHit: served from cache with no database read.
	ResultMarkerHit LookupResult = "marker_hit"
	// ResultFingerprintMatch: the fingerprint was recomputed and the cached data still matched.
	ResultFingerprintMatch LookupResult = "fingerprint_match"
	// ResultFullRefetch: the data was loaded again.
	ResultFullRefetch LookupResult = "full_refetch"
	// ResultFingerprintError: the fingerprint could not be computed, so the cache was bypassed.
	ResultFingerprintError LookupResult = "fingerprint_error"
)

// Observer receives the outcome of fingerprinted reads (the permission cache metrics).
type Observer interface {
	Lookup(ctx context.Context, result LookupResult)
	FingerprintDuration(ctx context.Context, took time.Duration)
}

type noObserver struct{}

func (noObserver) Lookup(context.Context, LookupResult)               {}
func (noObserver) FingerprintDuration(context.Context, time.Duration) {}

// FingerprintedEntry describes data cached for a long time and revalidated cheaply.
//
// The data key holds the payload with the fingerprint it was loaded under. The marker key is
// short-lived and means "validated recently": while it is live the data is served with no database
// read. When it has expired, Fingerprint (one light query) decides whether the cached data is still
// current; only a mismatch pays for Load.
type FingerprintedEntry[T any] struct {
	DataKey   string
	MarkerKey string
	// MarkerTTL is how long a validation is trusted. Zero disables the marker: every read checks
	// the fingerprint.
	MarkerTTL time.Duration
	DataTTL   time.Duration
	// Fingerprint returns a value that changes whenever the data would.
	Fingerprint func(ctx context.Context) (string, error)
	Load        func(ctx context.Context) (T, error)
	// Check: see Entry.Check.
	Check func(value *T) error
}

type fingerprinted[T any] struct {
	Fingerprint string `json:"fingerprint"`
	Payload     T      `json:"payload"`
}

// GetFingerprinted returns the data for e, from cache when it is still current.
func GetFingerprinted[T any](ctx context.Context, c *Cache, e FingerprintedEntry[T]) (T, error) {
	usesMarker := e.MarkerTTL > 0
	markerLive := false
	if usesMarker {
		_, markerLive = c.get(ctx, e.MarkerKey, "cache: marker read failed")
	}
	raw, hasData := c.get(ctx, e.DataKey, "cache: data read failed")

	var cached fingerprinted[T]
	cachedReadable := false
	if hasData {
		err := decode(raw, &cached, func(f *fingerprinted[T]) error {
			if e.Check == nil {
				return nil
			}
			return e.Check(&f.Payload)
		})
		cachedReadable = err == nil
		if err != nil {
			c.logger.WarnContext(ctx, "cache: cached data unreadable, loading instead", "key", e.DataKey, "err", err)
		}
	}

	if markerLive && cachedReadable {
		c.observer.Lookup(ctx, ResultMarkerHit)
		return cached.Payload, nil
	}

	started := time.Now()
	current, err := e.Fingerprint(ctx)
	c.observer.FingerprintDuration(ctx, time.Since(started))
	if err != nil {
		c.observer.Lookup(ctx, ResultFingerprintError)
		c.logger.ErrorContext(ctx, "cache: fingerprint failed, bypassing cache", "key", e.DataKey, "err", err)
		return e.Load(ctx)
	}

	if cachedReadable && cached.Fingerprint == current {
		if usesMarker {
			c.set(ctx, e.MarkerKey, e.MarkerTTL, current, "cache: marker reset failed")
		}
		c.observer.Lookup(ctx, ResultFingerprintMatch)
		return cached.Payload, nil
	}

	c.observer.Lookup(ctx, ResultFullRefetch)
	value, err := e.Load(ctx)
	if err != nil {
		return value, err
	}
	encoded, err := json.Marshal(fingerprinted[T]{Fingerprint: current, Payload: value})
	if err != nil {
		c.logger.WarnContext(ctx, "cache: value not encodable, not cached", "key", e.DataKey, "err", err)
		return value, nil
	}
	c.set(ctx, e.DataKey, e.DataTTL, string(encoded), "cache: data write failed")
	if usesMarker {
		c.set(ctx, e.MarkerKey, e.MarkerTTL, current, "cache: marker write failed")
	}
	return value, nil
}

// legacyMarker is what markers held before they carried the fingerprint; pods of an older release
// still write it, and it says nothing about which data is live.
const legacyMarker = "1"

// FingerprintKeys names the keys and fingerprint source of a FingerprintedEntry, for
// ServedFingerprint.
type FingerprintKeys struct {
	DataKey     string
	MarkerKey   string
	MarkerTTL   time.Duration
	Fingerprint func(ctx context.Context) (string, error)
}

// ServedFingerprint returns the fingerprint of the data GetFingerprinted serves for these keys: the
// marker's value while it is live, otherwise a fresh one (renewing the marker when the stored data
// still matches). A second cache keyed by it cannot pair a new fingerprint with an answer built
// from older cached data.
func ServedFingerprint(ctx context.Context, c *Cache, k FingerprintKeys) (string, error) {
	if k.MarkerTTL <= 0 {
		return k.Fingerprint(ctx)
	}
	if marker, live := c.get(ctx, k.MarkerKey, "cache: marker read failed"); live && marker != legacyMarker {
		return marker, nil
	}

	current, err := k.Fingerprint(ctx)
	if err != nil {
		return "", err
	}
	if raw, found := c.get(ctx, k.DataKey, "cache: data read failed"); found {
		var cached struct {
			Fingerprint string `json:"fingerprint"`
		}
		if json.Unmarshal([]byte(raw), &cached) == nil && cached.Fingerprint == current {
			c.set(ctx, k.MarkerKey, k.MarkerTTL, current, "cache: marker reset failed")
		}
	}
	return current, nil
}
