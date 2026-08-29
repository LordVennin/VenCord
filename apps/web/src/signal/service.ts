import {
  KeyHelper,
  SessionBuilder,
  SessionCipher,
  SignalProtocolAddress,
  type DeviceType,
} from "@privacyresearch/libsignal-protocol-typescript";

import type { ApiClient, WireBundle } from "../api.ts";
import { arrayBufferToBase64, base64ToArrayBuffer, base64ToBinaryString, binaryStringToBase64 } from "../b64.ts";
import type { SignalProtocolStore } from "./store.ts";

// Each device is its own Signal address: name = device UUID, deviceId = 1.
const SIGNAL_DEVICE_SLOT = 1;
const ONE_TIME_PREKEY_BATCH = 50;
const ONE_TIME_PREKEY_LOW_WATER = 20;
// Signed prekeys rotate weekly (Signal's reference clients use days-to-weeks):
// a leaked signed prekey then only helps an attacker for the rotation window.
// Old signed prekeys stay in the local store, so prekey messages built from a
// bundle claimed just before rotation still decrypt.
const SIGNED_PREKEY_ROTATION_MS = 7 * 24 * 60 * 60 * 1000;
// Same iteration count as the Signal reference clients, so numbers are
// comparably expensive to brute-force.
const FINGERPRINT_ITERATIONS = 5200;
const FINGERPRINT_VERSION = 0;

// Safety-number construction matching libsignal's FingerprintGenerator, but
// on native WebCrypto: the library's own implementation hard-codes its
// bundled msrcrypto polyfill, whose async digest stalls in browser bundles.
// Construction: iterate SHA-512 over (version ‖ key ‖ identifier) chained
// with the key, take five-byte chunks mod 100000 → 30 digits per party,
// sort both parties' halves and concatenate → a symmetric 60-digit number.
async function fingerprintHalf(identifier: string, identityKey: ArrayBuffer, iterations: number): Promise<string> {
  const versionBytes = new Uint8Array(new Uint16Array([FINGERPRINT_VERSION]).buffer);
  const keyBytes = new Uint8Array(identityKey);
  const identifierBytes = new TextEncoder().encode(identifier);

  const concat = (a: Uint8Array, b: Uint8Array, c?: Uint8Array): Uint8Array<ArrayBuffer> => {
    const merged = new Uint8Array(a.length + b.length + (c?.length ?? 0));
    merged.set(a, 0);
    merged.set(b, a.length);

    if (c) {
      merged.set(c, a.length + b.length);
    }

    return merged;
  };

  let digest = concat(versionBytes, keyBytes, identifierBytes);

  for (let i = 0; i < iterations; i += 1) {
    digest = new Uint8Array(await crypto.subtle.digest("SHA-512", concat(digest, keyBytes)));
  }

  let half = "";

  for (let offset = 0; offset < 30; offset += 5) {
    const chunk =
      (digest[offset] * 2 ** 32 +
        digest[offset + 1] * 2 ** 24 +
        digest[offset + 2] * 2 ** 16 +
        digest[offset + 3] * 2 ** 8 +
        digest[offset + 4]) %
      100000;
    half += String(chunk).padStart(5, "0");
  }

  return half;
}

export type EncryptedOutbound = { recipientDeviceId: string; messageType: number; body: string };

function toAddress(deviceUuid: string): SignalProtocolAddress {
  return new SignalProtocolAddress(deviceUuid, SIGNAL_DEVICE_SLOT);
}

export class SignalService {
  private readonly store: SignalProtocolStore;
  private readonly api: ApiClient;

  constructor(store: SignalProtocolStore, api: ApiClient) {
    this.store = store;
    this.api = api;
  }

  // Generates the identity on first run; no-ops afterwards.
  async ensureIdentity(): Promise<void> {
    if (await this.store.getIdentityKeyPair()) {
      return;
    }

    const keyPair = await KeyHelper.generateIdentityKeyPair();
    const registrationId = KeyHelper.generateRegistrationId();
    await this.store.initializeIdentity({ keyPair, registrationId });
  }

  // Publishes a fresh bundle if the server has none for this device, rotates
  // the signed prekey when the published one is older than the rotation
  // window, or tops up one-time prekeys when the pool runs low. Key ids
  // increase monotonically across publishes so a re-publish can never collide
  // with claimed ids. The identity key never changes here — rotation is
  // invisible to peers and never touches established sessions.
  async ensurePublishedBundle(
    deviceId: string,
    serverHasBundle: boolean,
    serverOneTimeCount: number,
    rotationMs = SIGNED_PREKEY_ROTATION_MS
  ): Promise<void> {
    await this.ensureIdentity();
    const identityKeyPair = await this.store.getIdentityKeyPair();
    const registrationId = await this.store.getLocalRegistrationId();

    if (!identityKeyPair || registrationId === undefined) {
      throw new Error("Local Signal identity is missing.");
    }

    const publishedAt = await this.store.getValue<number>("signedPreKeyPublishedAt");
    const rotationDue = serverHasBundle && publishedAt !== undefined && Date.now() - publishedAt >= rotationMs;

    if (!serverHasBundle || rotationDue) {
      const signedKeyId = ((await this.store.getValue<number>("nextSignedPreKeyId")) ?? 0) + 1;
      const signedPreKey = await KeyHelper.generateSignedPreKey(identityKeyPair, signedKeyId);
      await this.store.storeSignedPreKey(signedPreKey.keyId, signedPreKey.keyPair);
      await this.store.setValue("nextSignedPreKeyId", signedKeyId);

      const oneTimePreKeys = await this.generateOneTimePreKeys(ONE_TIME_PREKEY_BATCH);

      await this.api.uploadBundle(deviceId, {
        registrationId,
        identityKey: arrayBufferToBase64(identityKeyPair.pubKey),
        signedPreKey: {
          keyId: signedPreKey.keyId,
          publicKey: arrayBufferToBase64(signedPreKey.keyPair.pubKey),
          signature: arrayBufferToBase64(signedPreKey.signature),
        },
        oneTimePreKeys,
      });
      await this.store.setValue("signedPreKeyPublishedAt", Date.now());
      return;
    }

    if (publishedAt === undefined) {
      // Devices published before rotation existed: start the clock now.
      await this.store.setValue("signedPreKeyPublishedAt", Date.now());
    }

    if (serverOneTimeCount < ONE_TIME_PREKEY_LOW_WATER) {
      const oneTimePreKeys = await this.generateOneTimePreKeys(ONE_TIME_PREKEY_BATCH);
      await this.api.topUpOneTimePreKeys(deviceId, oneTimePreKeys);
    }
  }

  private async generateOneTimePreKeys(count: number): Promise<Array<{ keyId: number; publicKey: string }>> {
    const startId = ((await this.store.getValue<number>("nextOneTimePreKeyId")) ?? 0) + 1;
    const publicKeys: Array<{ keyId: number; publicKey: string }> = [];

    for (let keyId = startId; keyId < startId + count; keyId += 1) {
      const preKey = await KeyHelper.generatePreKey(keyId);
      await this.store.storePreKey(preKey.keyId, preKey.keyPair);
      publicKeys.push({ keyId: preKey.keyId, publicKey: arrayBufferToBase64(preKey.keyPair.pubKey) });
    }

    await this.store.setValue("nextOneTimePreKeyId", startId + count - 1);
    return publicKeys;
  }

  private static toDeviceType(bundle: WireBundle): DeviceType {
    return {
      identityKey: base64ToArrayBuffer(bundle.identityKey),
      signedPreKey: {
        keyId: bundle.signedPreKey.keyId,
        publicKey: base64ToArrayBuffer(bundle.signedPreKey.publicKey),
        signature: base64ToArrayBuffer(bundle.signedPreKey.signature),
      },
      ...(bundle.preKey
        ? { preKey: { keyId: bundle.preKey.keyId, publicKey: base64ToArrayBuffer(bundle.preKey.publicKey) } }
        : {}),
      registrationId: bundle.registrationId,
    };
  }

  async hasSession(remoteDeviceUuid: string): Promise<boolean> {
    return new SessionCipher(this.store, toAddress(remoteDeviceUuid)).hasOpenSession();
  }

  // Session records in IndexedDB are shared by every tab of this origin, and
  // each encrypt/decrypt is a read-modify-write of ratchet state. libsignal's
  // internal SessionLock only serializes within one tab; this Web Lock
  // serializes across tabs, so two tabs sending concurrently can't reuse a
  // ratchet counter (which produces undecryptable messages for the peer).
  private async withSessionLock<T>(task: () => Promise<T>): Promise<T> {
    if (typeof navigator !== "undefined" && navigator.locks?.request) {
      return navigator.locks.request("venpoint-signal-sessions", task) as Promise<T>;
    }

    return task();
  }

  // Encrypts one plaintext for one remote device, bootstrapping a session
  // from a claimed prekey bundle when none exists yet. All X3DH and Double
  // Ratchet work happens inside libsignal.
  async encryptTo(recipientUsername: string, remoteDeviceUuid: string, plaintext: string): Promise<EncryptedOutbound> {
    return this.withSessionLock(async () => {
      const address = toAddress(remoteDeviceUuid);
      const cipher = new SessionCipher(this.store, address);

      if (!(await cipher.hasOpenSession())) {
        const claimed = await this.api.claimPrekeyBundle(recipientUsername, remoteDeviceUuid);
        const builder = new SessionBuilder(this.store, address);
        await builder.processPreKey(SignalService.toDeviceType(claimed.bundle));
      }

      const message = await cipher.encrypt(new TextEncoder().encode(plaintext).buffer as ArrayBuffer);

      if (!message.body) {
        throw new Error("Encryption produced an empty message body.");
      }

      return {
        recipientDeviceId: remoteDeviceUuid,
        messageType: message.type,
        body: binaryStringToBase64(message.body),
      };
    });
  }

  // The library throws "Identity key changed" / "Unknown identity key" when a
  // peer's long-term key no longer matches the pinned one. That either means
  // the peer legitimately reset their device — or someone is in the middle.
  static isIdentityChangeError(error: unknown): boolean {
    return error instanceof Error && /identity key/i.test(error.message);
  }

  // 60-digit safety number for this device ↔ remote device, symmetric by
  // construction: both sides see the same number, so comparing it over a
  // trusted channel (in person, a call) rules out a man-in-the-middle.
  // Returns null until a session has pinned the remote identity.
  async getSafetyNumber(remoteDeviceUuid: string): Promise<string | null> {
    const identityKeyPair = await this.store.getIdentityKeyPair();
    const remoteIdentity = await this.store.getRemoteIdentity(remoteDeviceUuid);

    if (!identityKeyPair || !remoteIdentity) {
      return null;
    }

    const localDeviceId = await this.store.getValue<string>("localDeviceId");

    if (!localDeviceId) {
      return null;
    }

    const [localHalf, remoteHalf] = await Promise.all([
      fingerprintHalf(localDeviceId, identityKeyPair.pubKey, FINGERPRINT_ITERATIONS),
      fingerprintHalf(remoteDeviceUuid, remoteIdentity, FINGERPRINT_ITERATIONS),
    ]);

    return [localHalf, remoteHalf].sort().join("");
  }

  async rememberLocalDeviceId(deviceId: string): Promise<void> {
    await this.store.setValue("localDeviceId", deviceId);
  }

  // Explicit user acceptance of a peer's new identity: unpin and drop the
  // session; the next message in either direction re-establishes both.
  async acceptNewIdentity(remoteDeviceUuid: string): Promise<void> {
    await this.store.resetPeerTrust(remoteDeviceUuid, toAddress(remoteDeviceUuid).toString());
  }

  // Session-only reset for ratchet desync recovery (e.g. a mobile browser
  // killed mid-persist rolled the peer's state back). The identity pin is
  // untouched, so the rebuilt session must present the same identity key.
  async resetSession(remoteDeviceUuid: string): Promise<void> {
    await this.withSessionLock(() => this.store.removeSession(toAddress(remoteDeviceUuid).toString()));
  }

  async decryptFrom(senderDeviceUuid: string, messageType: number, bodyBase64: string): Promise<string> {
    return this.withSessionLock(async () => {
      const cipher = new SessionCipher(this.store, toAddress(senderDeviceUuid));
      const body = base64ToBinaryString(bodyBase64);
      const plaintext =
        messageType === 3
          ? await cipher.decryptPreKeyWhisperMessage(body, "binary")
          : await cipher.decryptWhisperMessage(body, "binary");

      return new TextDecoder().decode(plaintext);
    });
  }
}
