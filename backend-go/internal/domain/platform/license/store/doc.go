// Package store holds the License domain's state. License owns no tables: a cloud org's plan and
// the record of what usage was last reported live in the key store, shared with every pod. So
// there is no Postgres store or in-memory fake here; both caches sit on keystore.KeyStore and are
// tested on keystore.NewMemoryKeyStore.
//
// Key names, value formats and expiries are frozen: pods of the previous release (including the
// TypeScript backend) share them during a rolling deploy.
package store
