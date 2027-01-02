package kem

import (
	"bytes"
	"encoding/hex"
)

// Imported private keys are parsed by hand rather than with encoding/asn1:
// the import must refuse every non-canonical encoding (long-form lengths that
// fit the short form, leading zero length bytes, trailing data) so that one
// key has exactly one accepted byte representation.

const maxDERNestingDepth = 16

type tlv struct {
	tag   byte
	value []byte
	end   int
}

func readCanonicalTLV(buf []byte, offset int) (tlv, bool) {
	if offset+2 > len(buf) {
		return tlv{}, false
	}
	firstTagByte := buf[offset]
	lenOffset := offset + 1

	if firstTagByte%32 == 31 {
		if lenOffset >= len(buf) || buf[lenOffset] == 0x80 {
			return tlv{}, false
		}
		tagNumber, bytesRead := 0, 0
		for lenOffset < len(buf) {
			b := buf[lenOffset]
			lenOffset++
			bytesRead++
			if bytesRead > 4 {
				return tlv{}, false
			}
			tagNumber = tagNumber*128 + int(b%128)
			if b < 128 {
				break
			}
			if lenOffset >= len(buf) {
				return tlv{}, false
			}
		}
		if tagNumber < 31 {
			return tlv{}, false
		}
	}

	if lenOffset >= len(buf) {
		return tlv{}, false
	}
	lenByte := buf[lenOffset]
	contentStart := lenOffset + 1
	contentLength := int(lenByte)

	if lenByte >= 128 {
		numLengthBytes := int(lenByte) - 128
		if numLengthBytes == 0 || numLengthBytes > 4 || contentStart+numLengthBytes > len(buf) {
			return tlv{}, false
		}
		if buf[contentStart] == 0 {
			return tlv{}, false
		}
		contentLength = 0
		for i := range numLengthBytes {
			contentLength = contentLength*256 + int(buf[contentStart+i])
		}
		if contentLength < 128 {
			return tlv{}, false
		}
		contentStart += numLengthBytes
	}

	end := contentStart + contentLength
	if end > len(buf) {
		return tlv{}, false
	}
	return tlv{tag: firstTagByte, value: buf[contentStart:end], end: end}, true
}

func hasCanonicalTree(buf []byte, depth int) bool {
	if depth > maxDERNestingDepth {
		return false
	}
	offset := 0
	for offset < len(buf) {
		item, ok := readCanonicalTLV(buf, offset)
		if !ok {
			return false
		}
		isConstructed := (item.tag/32)%2 == 1
		if isConstructed && !hasCanonicalTree(item.value, depth+1) {
			return false
		}
		offset = item.end
	}
	return true
}

type parsedPrivateKey struct {
	algorithm         Algorithm
	innerKey          []byte
	embeddedPublicKey []byte
}

// parsePKCS8 accepts a PKCS#8 v0 key or a v1 key that carries its public key.
func parsePKCS8(der []byte) (parsedPrivateKey, bool) {
	outer, ok := readCanonicalTLV(der, 0)
	if !ok || outer.tag != 0x30 || outer.end != len(der) {
		return parsedPrivateKey{}, false
	}
	seq := outer.value

	version, ok := readCanonicalTLV(seq, 0)
	if !ok || version.tag != 0x02 || len(version.value) != 1 || version.value[0] > 1 {
		return parsedPrivateKey{}, false
	}
	isV1 := version.value[0] == 1

	algorithmID, ok := readCanonicalTLV(seq, version.end)
	if !ok || algorithmID.tag != 0x30 {
		return parsedPrivateKey{}, false
	}
	oid, ok := readCanonicalTLV(algorithmID.value, 0)
	if !ok || oid.tag != 0x06 || oid.end != len(algorithmID.value) {
		return parsedPrivateKey{}, false
	}
	algorithm, ok := algorithmByOID[hex.EncodeToString(oid.value)]
	if !ok {
		return parsedPrivateKey{}, false
	}

	privateKey, ok := readCanonicalTLV(seq, algorithmID.end)
	if !ok || privateKey.tag != 0x04 {
		return parsedPrivateKey{}, false
	}

	offset := privateKey.end
	if offset < len(seq) && seq[offset] == 0xa0 {
		attributes, ok := readCanonicalTLV(seq, offset)
		if !ok || !hasCanonicalTree(attributes.value, 0) {
			return parsedPrivateKey{}, false
		}
		offset = attributes.end
	}

	var embeddedPublicKey []byte
	if offset < len(seq) && seq[offset] == 0x81 {
		if !isV1 {
			return parsedPrivateKey{}, false
		}
		public, ok := readCanonicalTLV(seq, offset)
		if !ok || len(public.value) < 2 || public.value[0] != 0x00 {
			return parsedPrivateKey{}, false
		}
		embeddedPublicKey = public.value[1:]
		offset = public.end
	}

	if offset != len(seq) || (isV1 && embeddedPublicKey == nil) {
		return parsedPrivateKey{}, false
	}
	return parsedPrivateKey{algorithm: algorithm, innerKey: privateKey.value, embeddedPublicKey: embeddedPublicKey}, true
}

// isValidInnerKey accepts the three RFC 9935 private key forms: seed,
// expanded key, or both.
func isValidInnerKey(inner []byte, expandedKeyBytes int) bool {
	top, ok := readCanonicalTLV(inner, 0)
	if !ok || top.end != len(inner) {
		return false
	}
	switch top.tag {
	case 0x80:
		return len(top.value) == seedBytes
	case 0x04:
		return len(top.value) == expandedKeyBytes
	case 0x30:
		seed, ok := readCanonicalTLV(top.value, 0)
		if !ok || seed.tag != 0x04 || len(seed.value) != seedBytes {
			return false
		}
		expanded, ok := readCanonicalTLV(top.value, seed.end)
		if !ok || expanded.tag != 0x04 || len(expanded.value) != expandedKeyBytes {
			return false
		}
		return expanded.end == len(top.value)
	default:
		return false
	}
}

func rawPublicKeyFromSPKI(spki []byte) ([]byte, bool) {
	outer, ok := readCanonicalTLV(spki, 0)
	if !ok || outer.tag != 0x30 || outer.end != len(spki) {
		return nil, false
	}
	algorithmID, ok := readCanonicalTLV(outer.value, 0)
	if !ok || algorithmID.tag != 0x30 {
		return nil, false
	}
	bitString, ok := readCanonicalTLV(outer.value, algorithmID.end)
	if !ok || bitString.tag != 0x03 || bitString.end != len(outer.value) || len(bitString.value) < 2 || bitString.value[0] != 0x00 {
		return nil, false
	}
	return bytes.Clone(bitString.value[1:]), true
}
