import {
  Direction,
  type KeyPairType,
  type SessionRecordType,
  type StorageType,
} from "@privacyresearch/libsignal-protocol-typescript";

// Minimal async key-value contract so the same StorageType implementation can
// run over IndexedDB in the browser and over a Map in Node tests.
export interface KeyValueBackend {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  keys?(): Promise<string[]>;
}

export class MapBackend implements KeyValueBackend {
  private readonly map = new Map<string, unknown>();

  async get(key: string): Promise<unknown> {
    return this.map.get(key);
  }

  async put(key: string, value: unknown): Promise<void> {
    this.map.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

const IDB_STORE = "kv";

export class IndexedDbBackend implements KeyValueBackend {
  private readonly dbPromise: Promise<IDBDatabase>;

  constructor(databaseName: string) {
    this.dbPromise = new Promise((resolvePromise, rejectPromise) => {
      const request = indexedDB.open(databaseName, 1);

      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(IDB_STORE)) {
          request.result.createObjectStore(IDB_STORE);
        }
      };

      request.onsuccess = () => resolvePromise(request.result);
      request.onerror = () => rejectPromise(request.error ?? new Error("Unable to open IndexedDB."));
    });
  }

  private async transaction(mode: IDBTransactionMode): Promise<IDBObjectStore> {
    const db = await this.dbPromise;
    return db.transaction(IDB_STORE, mode).objectStore(IDB_STORE);
  }

  private awaitRequest<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolvePromise, rejectPromise) => {
      request.onsuccess = () => resolvePromise(request.result);
      request.onerror = () => rejectPromise(request.error ?? new Error("IndexedDB request failed."));
    });
  }

  async get(key: string): Promise<unknown> {
    return this.awaitRequest((await this.transaction("readonly")).get(key));
  }

  // Writes resolve on transaction COMMIT, not request success: a request's
  // onsuccess fires before the data is visible to other connections, so
  // resolving there lets another tab read stale session state even when the
  // calls are serialized by a Web Lock (which forks the ratchet → Bad MAC).
  private async committedWrite(operate: (store: IDBObjectStore) => void): Promise<void> {
    const db = await this.dbPromise;

    return new Promise((resolvePromise, rejectPromise) => {
      const transaction = db.transaction(IDB_STORE, "readwrite");
      operate(transaction.objectStore(IDB_STORE));
      transaction.oncomplete = () => resolvePromise();
      transaction.onerror = () => rejectPromise(transaction.error ?? new Error("IndexedDB transaction failed."));
      transaction.onabort = () => rejectPromise(transaction.error ?? new Error("IndexedDB transaction aborted."));
    });
  }

  async put(key: string, value: unknown): Promise<void> {
    await this.committedWrite((store) => store.put(value, key));
  }

  async delete(key: string): Promise<void> {
    await this.committedWrite((store) => store.delete(key));
  }

  async keys(): Promise<string[]> {
    const all = await this.awaitRequest((await this.transaction("readonly")).getAllKeys());
    return all.filter((key): key is string => typeof key === "string");
  }
}

function buffersEqual(a: ArrayBuffer, b: ArrayBuffer): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }

  const viewA = new Uint8Array(a);
  const viewB = new Uint8Array(b);

  for (let i = 0; i < viewA.length; i += 1) {
    if (viewA[i] !== viewB[i]) {
      return false;
    }
  }

  return true;
}

function addressName(encodedAddress: string): string {
  // "name.deviceId" → "name"; our device UUIDs contain no dots.
  const separator = encodedAddress.lastIndexOf(".");
  return separator === -1 ? encodedAddress : encodedAddress.slice(0, separator);
}

// StorageType implementation for libsignal, plus identity bootstrap helpers.
// Identity trust model is trust-on-first-use per remote device.
export class SignalProtocolStore implements StorageType {
  private readonly backend: KeyValueBackend;

  constructor(backend: KeyValueBackend) {
    this.backend = backend;
  }

  async initializeIdentity(identity: { keyPair: KeyPairType; registrationId: number }): Promise<void> {
    await this.backend.put("identityKeyPair", identity.keyPair);
    await this.backend.put("registrationId", identity.registrationId);
  }

  async getIdentityKeyPair(): Promise<KeyPairType | undefined> {
    return (await this.backend.get("identityKeyPair")) as KeyPairType | undefined;
  }

  async getLocalRegistrationId(): Promise<number | undefined> {
    return (await this.backend.get("registrationId")) as number | undefined;
  }

  async isTrustedIdentity(identifier: string, identityKey: ArrayBuffer, _direction: Direction): Promise<boolean> {
    const trusted = (await this.backend.get(`identity:${identifier}`)) as ArrayBuffer | undefined;
    return trusted === undefined || buffersEqual(trusted, identityKey);
  }

  async saveIdentity(encodedAddress: string, publicKey: ArrayBuffer): Promise<boolean> {
    const name = addressName(encodedAddress);
    const existing = (await this.backend.get(`identity:${name}`)) as ArrayBuffer | undefined;

    if (existing !== undefined && !buffersEqual(existing, publicKey)) {
      // Enforcement lives here rather than in isTrustedIdentity alone: the
      // library's inbound prekey-message path (SessionBuilder.processV3)
      // calls isTrustedIdentity without awaiting it, so its check never
      // fires. saveIdentity IS awaited on that path — refusing to overwrite
      // a pinned key here is what actually stops an unapproved identity
      // change. resetPeerTrust() is the explicit user-approved unpin.
      throw new Error("Identity key changed");
    }

    await this.backend.put(`identity:${name}`, publicKey);
    return false;
  }

  async loadPreKey(keyId: string | number): Promise<KeyPairType | undefined> {
    return (await this.backend.get(`prekey:${keyId}`)) as KeyPairType | undefined;
  }

  async storePreKey(keyId: string | number, keyPair: KeyPairType): Promise<void> {
    await this.backend.put(`prekey:${keyId}`, keyPair);
  }

  async removePreKey(keyId: string | number): Promise<void> {
    await this.backend.delete(`prekey:${keyId}`);
  }

  async loadSignedPreKey(keyId: string | number): Promise<KeyPairType | undefined> {
    return (await this.backend.get(`signedprekey:${keyId}`)) as KeyPairType | undefined;
  }

  async storeSignedPreKey(keyId: string | number, keyPair: KeyPairType): Promise<void> {
    await this.backend.put(`signedprekey:${keyId}`, keyPair);
  }

  async removeSignedPreKey(keyId: string | number): Promise<void> {
    await this.backend.delete(`signedprekey:${keyId}`);
  }

  async loadSession(encodedAddress: string): Promise<SessionRecordType | undefined> {
    return (await this.backend.get(`session:${encodedAddress}`)) as SessionRecordType | undefined;
  }

  async storeSession(encodedAddress: string, record: SessionRecordType): Promise<void> {
    await this.backend.put(`session:${encodedAddress}`, record);
  }

  async getRemoteIdentity(name: string): Promise<ArrayBuffer | undefined> {
    return (await this.backend.get(`identity:${name}`)) as ArrayBuffer | undefined;
  }

  // Drops the pinned identity and session for a remote device so the next
  // exchange re-establishes trust. Only ever called from an explicit user
  // action after an identity-change warning.
  async resetPeerTrust(name: string, encodedAddress: string): Promise<void> {
    await this.backend.delete(`identity:${name}`);
    await this.backend.delete(`session:${encodedAddress}`);
  }

  // Drops only the session (identity pin stays), for automatic recovery from
  // a desynced ratchet — the replacement session must still prove the same
  // identity key or saveIdentity rejects it.
  async removeSession(encodedAddress: string): Promise<void> {
    await this.backend.delete(`session:${encodedAddress}`);
  }

  // App-level bookkeeping shares the same backend (counters, cursors, etc.).
  async getValue<T>(key: string): Promise<T | undefined> {
    return (await this.backend.get(`app:${key}`)) as T | undefined;
  }

  async setValue<T>(key: string, value: T): Promise<void> {
    await this.backend.put(`app:${key}`, value);
  }

  async deleteValue(key: string): Promise<void> {
    await this.backend.delete(`app:${key}`);
  }

  // App keys matching a prefix (prefixes stripped of the app: namespace),
  // for local-storage management: clearing caches, deleting history.
  async listValueKeys(prefix: string): Promise<string[]> {
    if (!this.backend.keys) {
      return [];
    }

    const nsPrefix = `app:${prefix}`;
    return (await this.backend.keys())
      .filter((key) => key.startsWith(nsPrefix))
      .map((key) => key.slice("app:".length));
  }
}
