// Buffer's type allows a SharedArrayBuffer backing, which WebCrypto and the x509/asn1 libraries reject.
// No Buffer here is ever created over a SharedArrayBuffer, so this narrows the type without copying.
export const asNonSharedBuffer = (buffer: Buffer): Buffer<ArrayBuffer> => buffer as Buffer<ArrayBuffer>;

// A copy of exactly these bytes, for pkijs and asn1js, which take an ArrayBuffer: a Buffer's own `.buffer` can be
// Node's shared pool, holding other data around it.
export const toArrayBuffer = (view: Uint8Array): ArrayBuffer => new Uint8Array(view).buffer;
