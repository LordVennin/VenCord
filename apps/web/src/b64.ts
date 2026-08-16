export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";

  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }

  return btoa(binary);
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes.buffer;
}

// SessionCipher.encrypt() returns the ciphertext as a "binary string" (one
// char per byte). Transport-encode it as base64 for JSON.
export function binaryStringToBase64(binary: string): string {
  return btoa(binary);
}

export function base64ToBinaryString(base64: string): string {
  return atob(base64);
}
