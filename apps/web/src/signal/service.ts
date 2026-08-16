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

  // Publishes a fresh bundle if the server has none for this device, or tops
  // up one-time prekeys when the pool runs low. Key ids increase monotonically
  // across publishes so a re-publish can never collide with claimed ids.
  async ensurePublishedBundle(deviceId: string, serverHasBundle: boolean, serverOneTimeCount: number): Promise<void> {
    await this.ensureIdentity();
    const identityKeyPair = await this.store.getIdentityKeyPair();
    const registrationId = await this.store.getLocalRegistrationId();

    if (!identityKeyPair || registrationId === undefined) {
      throw new Error("Local Signal identity is missing.");
    }

    if (!serverHasBundle) {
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
      return;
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

  // Encrypts one plaintext for one remote device, bootstrapping a session
  // from a claimed prekey bundle when none exists yet. All X3DH and Double
  // Ratchet work happens inside libsignal.
  async encryptTo(recipientUsername: string, remoteDeviceUuid: string, plaintext: string): Promise<EncryptedOutbound> {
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
  }

  async decryptFrom(senderDeviceUuid: string, messageType: number, bodyBase64: string): Promise<string> {
    const cipher = new SessionCipher(this.store, toAddress(senderDeviceUuid));
    const body = base64ToBinaryString(bodyBase64);
    const plaintext =
      messageType === 3
        ? await cipher.decryptPreKeyWhisperMessage(body, "binary")
        : await cipher.decryptWhisperMessage(body, "binary");

    return new TextDecoder().decode(plaintext);
  }
}
