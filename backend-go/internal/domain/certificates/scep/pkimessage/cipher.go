package pkimessage

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/des"
	"crypto/rand"
	"errors"
)

type blockKind int

const (
	blockAES blockKind = iota
	blockDES3
)

type cipherSpec struct {
	keySize int
	block   blockKind
}

func (c cipherSpec) newBlock(key []byte) (cipher.Block, error) {
	if c.block == blockDES3 {
		return des.NewTripleDESCipher(key)
	}
	return aes.NewCipher(key)
}

func (c cipherSpec) decrypt(key, iv, ciphertext []byte) ([]byte, error) {
	block, err := c.newBlock(key)
	if err != nil {
		return nil, err
	}
	if len(iv) != block.BlockSize() || len(ciphertext) == 0 || len(ciphertext)%block.BlockSize() != 0 {
		return nil, errors.New("invalid CBC input")
	}
	plain := make([]byte, len(ciphertext))
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(plain, ciphertext)
	pad := int(plain[len(plain)-1])
	if pad == 0 || pad > block.BlockSize() || !bytes.Equal(plain[len(plain)-pad:], bytes.Repeat([]byte{byte(pad)}, pad)) {
		return nil, errors.New("invalid padding")
	}
	return plain[:len(plain)-pad], nil
}

// encrypt returns a fresh key, the IV and the PKCS#7-padded CBC ciphertext.
func (c cipherSpec) encrypt(plain []byte) (key, iv, ciphertext []byte, err error) {
	key = make([]byte, c.keySize)
	if _, err = rand.Read(key); err != nil {
		return nil, nil, nil, err
	}
	block, err := c.newBlock(key)
	if err != nil {
		return nil, nil, nil, err
	}
	iv = make([]byte, block.BlockSize())
	if _, err = rand.Read(iv); err != nil {
		return nil, nil, nil, err
	}
	pad := block.BlockSize() - len(plain)%block.BlockSize()
	padded := append(append([]byte{}, plain...), bytes.Repeat([]byte{byte(pad)}, pad)...)
	ciphertext = make([]byte, len(padded))
	cipher.NewCBCEncrypter(block, iv).CryptBlocks(ciphertext, padded)
	return key, iv, ciphertext, nil
}
