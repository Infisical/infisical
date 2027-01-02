package models

import (
	"encoding/asn1"
	"encoding/base64"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestStatusMatching(t *testing.T) {
	if got := StatusPending.Matching(); len(got) != 3 {
		t.Fatalf("pending matches %v", got)
	}
	if got := StatusIssued.Matching(); len(got) != 1 || got[0] != StatusIssued {
		t.Fatalf("issued matches %v", got)
	}
}

func TestCreatedAtWindow(t *testing.T) {
	at := time.Date(2026, 3, 4, 5, 6, 7, 8_000_000, time.UTC)
	id, err := uuid.NewV7()
	if err != nil {
		t.Fatal(err)
	}
	ms := at.UnixMilli()
	for i := 0; i < 6; i++ {
		id[i] = byte(ms >> (40 - 8*i))
	}
	from, to, ok := CreatedAtWindow(id)
	if !ok || !from.Equal(at) || to.Sub(from) != time.Millisecond {
		t.Fatalf("window %v %v %v", from, to, ok)
	}
	if _, _, ok := CreatedAtWindow(uuid.New()); ok {
		t.Fatal("v4 ids have no window")
	}
}

func TestDisplayValue(t *testing.T) {
	der, _ := asn1.MarshalWithParams("hello", "utf8")
	ext := CustomExtension{OID: "1.2.3.4", Value: base64.StdEncoding.EncodeToString(der)}
	if v := ext.DisplayValue(); v == nil || *v != "hello" {
		t.Fatalf("display %v", v)
	}
	printable, _ := asn1.MarshalWithParams("hello", "printable")
	if v := (CustomExtension{OID: "1.2.3.4", Value: base64.StdEncoding.EncodeToString(printable)}).DisplayValue(); v != nil {
		t.Fatalf("non-UTF8String has no display value, got %q", *v)
	}
}
