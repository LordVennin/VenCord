export type ApiUser = { id: string; username: string; displayName: string };

export type EmoteSummary = { emoteId: string; name: string; mimeType: string; size: number; createdAt: string };

export type ApiGroup = {
  id: string;
  name: string;
  creatorUserId: string;
  creatorUsername: string;
  createdAt: string;
  members: string[];
  wallpaper?: { updatedAt: string; options: WallpaperOptions } | null;
  nameplate?: { updatedAt: string; position: [number, number] } | null;
};

export type WallpaperOptions = { dim: number; fade: number; blur: number; fit: "cover" | "contain" | "tile" };

export type GroupRecipient = { username: string; devices: Array<{ id: string; hasBundle: boolean }> };

export type ProfileField = { label: string; value: string };

export type FriendEntry = {
  username: string;
  displayName: string;
  statusText: string | null;
  bio: string | null;
  accentColor: string | null;
  avatarEffect?: string | null;
  bubbleEffect?: string | null;
  imagePositions?: ImagePositions;
  nameplateVersion?: string | null;
  fields: ProfileField[];
};

export type ImageKind = "avatar" | "banner" | "nameplate";
export type ImagePositions = Partial<Record<ImageKind, [number, number]>>;

export type FriendState = {
  friends: FriendEntry[];
  incoming: FriendEntry[];
  outgoing: FriendEntry[];
};

export type MuteState = {
  conversations: Array<{ key: string; until: string }>;
  dndUntil: string | null;
};

export type ApiDevice = {
  id: string;
  deviceName: string;
  createdAt: string;
  lastSeenAt: string;
  hasBundle?: boolean;
  oneTimePreKeyCount?: number;
};

export type WireBundle = {
  registrationId: number;
  identityKey: string;
  signedPreKey: { keyId: number; publicKey: string; signature: string };
  preKey: { keyId: number; publicKey: string } | null;
  remainingOneTimePreKeys: number;
};

export type InboundWireMessage = {
  seq: number;
  senderUserId: string;
  senderUsername: string;
  senderDeviceId: string;
  messageType: number;
  body: string;
  createdAt: string;
};

// Long enough for a slow phone connection, short enough to notice a dead one.
const REQUEST_TIMEOUT_MS = 20_000;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  // The full error payload, for responses that carry more than code+message
  // (e.g. DEVICE_LIMIT_REACHED includes the device roster to choose from).
  readonly details: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const TOKEN_STORAGE_KEY = "venpoint.session.token";
const USER_STORAGE_KEY = "venpoint.session.user";

export class ApiClient {
  private token: string | null = localStorage.getItem(TOKEN_STORAGE_KEY);

  get currentUser(): ApiUser | null {
    const raw = localStorage.getItem(USER_STORAGE_KEY);

    try {
      return raw ? (JSON.parse(raw) as ApiUser) : null;
    } catch {
      return null;
    }
  }

  get isAuthenticated(): boolean {
    return this.token !== null;
  }

  // Sessions slide: the server attaches a fresh token to responses when the
  // current one is aging, so active users never hit the login screen.
  private absorbRefreshedToken(response: Response): void {
    const refreshed = response.headers.get("X-Refreshed-Token");

    if (refreshed && refreshed !== this.token) {
      this.token = refreshed;
      localStorage.setItem(TOKEN_STORAGE_KEY, refreshed);
    }
  }

  private async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    let response: Response;

    try {
      response = await fetch(`/api${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        // Callers that hold a request open on purpose (the long-poll) pass
        // their own signal; everything else gives up after a while instead
        // of hanging forever on a dead connection.
        signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (!signal && error instanceof DOMException && error.name === "TimeoutError") {
        throw new Error("The server did not answer in time.");
      }

      throw error;
    }

    this.absorbRefreshedToken(response);
    let unreadable = false;
    const payload = (await response.json().catch(() => {
      unreadable = true;
      return {};
    })) as Record<string, unknown>;

    if (!response.ok) {
      throw new ApiError(
        response.status,
        typeof payload.code === "string" ? payload.code : "UNKNOWN",
        typeof payload.message === "string" ? payload.message : `Request failed with status ${response.status}`,
        payload
      );
    }

    // A success whose body could not be read is not a success: treating it
    // as an empty answer hid broken connections behind blank or "NaN" UI.
    if (unreadable && response.status !== 204) {
      throw new ApiError(response.status, "UNREADABLE_REPLY", `The server's reply to ${method} ${path.split("?")[0]} could not be read.`);
    }

    return payload as T;
  }

  async register(username: string, displayName: string, password: string, inviteCode?: string): Promise<ApiUser> {
    const result = await this.request<{ user: ApiUser }>("POST", "/auth/register", {
      username,
      displayName,
      password,
      ...(inviteCode ? { inviteCode } : {}),
    });
    return result.user;
  }

  adminListUsers(): Promise<{ users: Array<{ username: string; displayName: string; createdAt: string; banned: boolean; admin: boolean }> }> {
    return this.request("GET", "/admin/users");
  }

  adminSetBan(username: string, banned: boolean): Promise<{ username: string; banned: boolean }> {
    return this.request("POST", `/admin/users/${encodeURIComponent(username)}/${banned ? "ban" : "unban"}`);
  }

  adminResetPassword(username: string): Promise<{ username: string; tempPassword: string }> {
    return this.request("POST", `/admin/users/${encodeURIComponent(username)}/reset-password`);
  }

  changePassword(currentPassword: string, newPassword: string): Promise<{ ok: boolean }> {
    return this.request("POST", "/auth/change-password", { currentPassword, newPassword });
  }

  async login(username: string, password: string): Promise<ApiUser> {
    const result = await this.request<{ token: string; user: ApiUser }>("POST", "/auth/login", { username, password });
    this.token = result.token;
    localStorage.setItem(TOKEN_STORAGE_KEY, result.token);
    localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(result.user));
    return result.user;
  }

  logout(): void {
    this.token = null;
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    localStorage.removeItem(USER_STORAGE_KEY);
  }

  searchUsers(query: string): Promise<{ users: ApiUser[] }> {
    return this.request("GET", `/users/search?q=${encodeURIComponent(query)}`);
  }

  registerDevice(deviceName: string, installationId: string): Promise<{ device: ApiDevice }> {
    return this.request("POST", "/devices", { deviceName, installationId });
  }

  getStorageUsage(): Promise<{ usedBytes: number; quotaBytes: number; maxFileBytes: number }> {
    return this.request("GET", "/me/storage");
  }

  listMyDevices(): Promise<{ devices: ApiDevice[] }> {
    return this.request("GET", "/devices/mine");
  }

  renameDevice(deviceId: string, deviceName: string): Promise<{ device: ApiDevice }> {
    return this.request("PATCH", `/devices/${encodeURIComponent(deviceId)}`, { deviceName });
  }

  removeDevice(deviceId: string): Promise<{ removed: string }> {
    return this.request("DELETE", `/devices/${encodeURIComponent(deviceId)}`);
  }

  desktopLatest(): Promise<{ installers: Record<string, { version: string; url: string; name?: string; size?: number }> }> {
    return this.request("GET", "/desktop/latest");
  }

  pushPublicKey(): Promise<{ publicKey: string | null }> {
    return this.request("GET", "/push/public-key");
  }

  savePushSubscription(deviceId: string, subscription: unknown): Promise<{ ok: boolean }> {
    return this.request("PUT", `/devices/${encodeURIComponent(deviceId)}/push-subscription`, subscription);
  }

  deletePushSubscription(deviceId: string): Promise<{ ok: boolean }> {
    return this.request("DELETE", `/devices/${encodeURIComponent(deviceId)}/push-subscription`);
  }

  getMutes(): Promise<MuteState> {
    return this.request("GET", "/mutes");
  }

  getCallsConfig(): Promise<{ enabled: boolean }> {
    return this.request("GET", "/calls/config");
  }

  sendTyping(conversation: string): Promise<{ ok: boolean }> {
    return this.request("POST", "/typing", { conversation });
  }

  getCallToken(conversation: string): Promise<{ token: string; wsUrl: string; room: string }> {
    return this.request("POST", "/calls/token", { conversation });
  }

  getActiveCalls(): Promise<{ calls: Array<{ conversation: string; participants: number; members: string[] }> }> {
    return this.request("GET", "/calls/active");
  }

  getPresence(): Promise<{ online: string[] }> {
    return this.request("GET", "/presence");
  }

  renameGroup(groupId: string, name: string): Promise<{ group: ApiGroup }> {
    return this.request("PUT", `/groups/${encodeURIComponent(groupId)}/name`, { name });
  }

  async setGroupAvatar(groupId: string, bytes: Blob): Promise<void> {
    const response = await fetch(`/api/groups/${encodeURIComponent(groupId)}/avatar`, {
      method: "PUT",
      headers: {
        "Content-Type": bytes.type || "image/jpeg",
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      },
      body: bytes,
    });

    this.absorbRefreshedToken(response);

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      throw new ApiError(
        response.status,
        typeof payload.code === "string" ? payload.code : "UPLOAD_FAILED",
        typeof payload.message === "string" ? payload.message : "Could not upload the picture."
      );
    }
  }

  deleteGroupAvatar(groupId: string): Promise<{ ok: boolean }> {
    return this.request("DELETE", `/groups/${encodeURIComponent(groupId)}/avatar`);
  }

  async fetchGroupAvatar(groupId: string): Promise<Blob | null> {
    const response = await fetch(`/api/groups/${encodeURIComponent(groupId)}/avatar`, {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
    });

    if (!response.ok) {
      return null;
    }

    return response.blob();
  }

  async setGroupWallpaper(groupId: string, bytes: Blob): Promise<void> {
    const response = await fetch(`/api/groups/${encodeURIComponent(groupId)}/wallpaper`, {
      method: "PUT",
      headers: {
        "Content-Type": bytes.type || "image/webp",
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      },
      body: bytes,
    });

    this.absorbRefreshedToken(response);

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      throw new ApiError(
        response.status,
        typeof payload.code === "string" ? payload.code : "UPLOAD_FAILED",
        typeof payload.message === "string" ? payload.message : "Could not upload the wallpaper."
      );
    }
  }

  async setGroupNameplate(groupId: string, bytes: Blob): Promise<void> {
    const response = await fetch(`/api/groups/${encodeURIComponent(groupId)}/nameplate`, {
      method: "PUT",
      headers: {
        "Content-Type": bytes.type || "image/webp",
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      },
      body: bytes,
    });

    this.absorbRefreshedToken(response);

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      throw new ApiError(
        response.status,
        typeof payload.code === "string" ? payload.code : "UPLOAD_FAILED",
        typeof payload.message === "string" ? payload.message : "Could not upload the nameplate."
      );
    }
  }

  setGroupNameplatePosition(groupId: string, position: [number, number] | null): Promise<{ position: [number, number] }> {
    return this.request("PUT", `/groups/${encodeURIComponent(groupId)}/nameplate/position`, {
      x: position ? position[0] : null,
      y: position ? position[1] : null,
    });
  }

  deleteGroupNameplate(groupId: string): Promise<{ ok: boolean }> {
    return this.request("DELETE", `/groups/${encodeURIComponent(groupId)}/nameplate`);
  }

  async fetchGroupNameplate(groupId: string): Promise<Blob | null> {
    const response = await fetch(`/api/groups/${encodeURIComponent(groupId)}/nameplate`, {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
    });

    if (!response.ok) {
      return null;
    }

    return response.blob();
  }

  setGroupWallpaperOptions(groupId: string, options: WallpaperOptions): Promise<{ options: WallpaperOptions }> {
    return this.request("PUT", `/groups/${encodeURIComponent(groupId)}/wallpaper/options`, options);
  }

  deleteGroupWallpaper(groupId: string): Promise<{ ok: boolean }> {
    return this.request("DELETE", `/groups/${encodeURIComponent(groupId)}/wallpaper`);
  }

  async fetchGroupWallpaper(groupId: string): Promise<Blob | null> {
    const response = await fetch(`/api/groups/${encodeURIComponent(groupId)}/wallpaper`, {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
    });

    if (!response.ok) {
      return null;
    }

    return response.blob();
  }

  muteConversation(key: string, until?: string): Promise<MuteState> {
    return this.request("PUT", `/mutes/${encodeURIComponent(key)}`, { until: until ?? null });
  }

  unmuteConversation(key: string): Promise<MuteState> {
    return this.request("DELETE", `/mutes/${encodeURIComponent(key)}`);
  }

  setDnd(until?: string): Promise<MuteState> {
    return this.request("PUT", "/dnd", { until: until ?? null });
  }

  clearDnd(): Promise<MuteState> {
    return this.request("DELETE", "/dnd");
  }

  createGroup(name: string, members: string[]): Promise<{ group: ApiGroup }> {
    return this.request("POST", "/groups", { name, members });
  }

  listGroups(): Promise<{ groups: ApiGroup[] }> {
    return this.request("GET", "/groups");
  }

  addGroupMember(groupId: string, username: string): Promise<{ group: ApiGroup }> {
    return this.request("POST", `/groups/${encodeURIComponent(groupId)}/members`, { username });
  }

  removeGroupMember(groupId: string, username: string): Promise<{ removed: string }> {
    return this.request("DELETE", `/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(username)}`);
  }

  listGroupRecipients(groupId: string): Promise<{ recipients: GroupRecipient[] }> {
    return this.request("GET", `/groups/${encodeURIComponent(groupId)}/recipients`);
  }

  listFriends(): Promise<FriendState> {
    return this.request("GET", "/friends");
  }

  sendFriendRequest(username: string): Promise<FriendState & { outcome: "requested" | "accepted" }> {
    return this.request("POST", "/friends/requests", { username });
  }

  acceptFriendRequest(username: string): Promise<FriendState> {
    return this.request("POST", `/friends/requests/${encodeURIComponent(username)}/accept`);
  }

  removeFriend(username: string): Promise<FriendState> {
    return this.request("DELETE", `/friends/${encodeURIComponent(username)}`);
  }

  setStatus(status: string): Promise<{ status: string | null }> {
    return this.request("PUT", "/users/me/profile", { status });
  }

  async uploadAvatar(bytes: Blob): Promise<void> {
    const response = await fetch("/api/users/me/avatar", {
      method: "PUT",
      headers: {
        "Content-Type": bytes.type || "image/jpeg",
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      },
      body: bytes,
    });

    this.absorbRefreshedToken(response);

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      throw new ApiError(
        response.status,
        typeof payload.code === "string" ? payload.code : "UNKNOWN",
        typeof payload.message === "string" ? payload.message : "Avatar upload failed."
      );
    }
  }

  deleteAvatar(): Promise<{ ok: boolean }> {
    return this.request("DELETE", "/users/me/avatar");
  }

  setBio(bio: string): Promise<{ bio: string | null }> {
    return this.request("PUT", "/users/me/bio", { bio });
  }

  setAccent(accent: string | null): Promise<{ accent: string | null }> {
    return this.request("PUT", "/users/me/accent", { accent: accent ?? "" });
  }

  setEffects(avatar: string | null, bubble: string | null): Promise<{ avatarEffect: string | null; bubbleEffect: string | null }> {
    return this.request("PUT", "/users/me/effects", { avatar, bubble });
  }

  setProfileFields(fields: ProfileField[]): Promise<{ fields: ProfileField[] }> {
    return this.request("PUT", "/users/me/fields", { fields });
  }

  setAppearOffline(enabled: boolean): Promise<{ appearOffline: boolean }> {
    return this.request("PUT", "/users/me/appear-offline", { enabled });
  }

  getMyProfile(): Promise<{
    statusText: string | null;
    bio: string | null;
    accentColor: string | null;
    avatarEffect?: string | null;
    bubbleEffect?: string | null;
    imagePositions?: ImagePositions;
    hasNameplate?: boolean;
    fields: ProfileField[];
    appearOffline: boolean;
  }> {
    return this.request("GET", "/me/profile");
  }

  async uploadBanner(bytes: Blob): Promise<void> {
    const response = await fetch("/api/users/me/banner", {
      method: "PUT",
      headers: {
        "Content-Type": bytes.type || "image/jpeg",
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      },
      body: bytes,
    });

    this.absorbRefreshedToken(response);

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      throw new ApiError(
        response.status,
        typeof payload.code === "string" ? payload.code : "UNKNOWN",
        typeof payload.message === "string" ? payload.message : "Banner upload failed."
      );
    }
  }

  async uploadNameplate(bytes: Blob): Promise<void> {
    const response = await fetch("/api/users/me/nameplate", {
      method: "PUT",
      headers: {
        "Content-Type": bytes.type || "image/webp",
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      },
      body: bytes,
    });

    this.absorbRefreshedToken(response);

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      throw new ApiError(
        response.status,
        typeof payload.code === "string" ? payload.code : "UNKNOWN",
        typeof payload.message === "string" ? payload.message : "Nameplate upload failed."
      );
    }
  }

  deleteNameplate(): Promise<{ ok: boolean }> {
    return this.request("DELETE", "/users/me/nameplate");
  }

  async fetchNameplate(username: string): Promise<Blob | null> {
    const response = await fetch(`/api/users/${encodeURIComponent(username)}/nameplate`, {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
    });

    if (!response.ok) {
      return null;
    }

    return response.blob();
  }

  setImagePosition(kind: ImageKind, position: [number, number] | null): Promise<{ imagePositions: ImagePositions }> {
    return this.request("PUT", "/users/me/image-position", {
      kind,
      x: position ? position[0] : null,
      y: position ? position[1] : null,
    });
  }

  deleteBanner(): Promise<{ ok: boolean }> {
    return this.request("DELETE", "/users/me/banner");
  }

  async fetchBanner(username: string): Promise<Blob | null> {
    const response = await fetch(`/api/users/${encodeURIComponent(username)}/banner`, {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
    });

    if (!response.ok) {
      return null;
    }

    return response.blob();
  }

  // Avatars need the bearer token, so they can't be plain <img src> URLs;
  // fetched as blobs and rendered via object URLs instead.
  async fetchAvatar(username: string): Promise<Blob | null> {
    const response = await fetch(`/api/users/${encodeURIComponent(username)}/avatar`, {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
    });

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      return null;
    }

    return response.blob();
  }

  listUserDevices(username: string): Promise<{ user: ApiUser; devices: ApiDevice[] }> {
    return this.request("GET", `/users/${encodeURIComponent(username)}/devices`);
  }

  uploadBundle(deviceId: string, bundle: unknown): Promise<{ ok: boolean; oneTimePreKeyCount: number }> {
    return this.request("PUT", `/devices/${encodeURIComponent(deviceId)}/keys`, bundle);
  }

  topUpOneTimePreKeys(deviceId: string, oneTimePreKeys: Array<{ keyId: number; publicKey: string }>): Promise<{ ok: boolean }> {
    return this.request("POST", `/devices/${encodeURIComponent(deviceId)}/keys/one-time`, { oneTimePreKeys });
  }

  claimPrekeyBundle(username: string, deviceId: string): Promise<{ deviceId: string; bundle: WireBundle }> {
    return this.request(
      "GET",
      `/users/${encodeURIComponent(username)}/devices/${encodeURIComponent(deviceId)}/prekey-bundle`
    );
  }

  sendMessages(
    senderDeviceId: string,
    messages: Array<{ recipientDeviceId: string; messageType: number; body: string }>,
    groupId?: string
  ): Promise<{ accepted: number }> {
    return this.request("POST", "/messages", {
      senderDeviceId,
      ...(groupId ? { groupId } : {}),
      messages: messages.map((message) => ({
        recipientDeviceId: message.recipientDeviceId,
        messageType: message.messageType,
        body: message.body,
      })),
    });
  }

  // Opens the SSE mailbox-notification stream. Uses fetch (not EventSource)
  // so the bearer token can travel in a header; the caller reads the body
  // stream and treats any event as "sync now".
  async openEventStream(deviceId: string, signal: AbortSignal): Promise<Response> {
    const response = await fetch(`/api/devices/${encodeURIComponent(deviceId)}/events`, {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
      signal,
    });

    this.absorbRefreshedToken(response);

    if (!response.ok || !response.body) {
      throw new ApiError(response.status, "STREAM_FAILED", `Event stream failed with status ${response.status}`);
    }

    return response;
  }

  // XMLHttpRequest rather than fetch: it is the only way to get upload
  // progress events, which drive the "Uploading … 43%" bar. A network-level
  // failure (offline, server unreachable, connection dropped mid-upload)
  // is reported as a distinct, plain-language error from an HTTP rejection.
  uploadBlob(
    ciphertext: ArrayBuffer,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<{ blobId: string; size: number; expiresAt: string }> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/blobs");
      xhr.setRequestHeader("Content-Type", "application/octet-stream");

      if (this.token) {
        xhr.setRequestHeader("Authorization", `Bearer ${this.token}`);
      }

      xhr.upload.addEventListener("progress", (event) => {
        if (onProgress) {
          onProgress(event.loaded, event.lengthComputable ? event.total : ciphertext.byteLength);
        }
      });
      xhr.addEventListener("error", () => reject(new Error("Upload failed: could not reach the server. Check your connection and try again.")));
      xhr.addEventListener("abort", () => reject(new Error("Upload cancelled.")));
      xhr.addEventListener("timeout", () => reject(new Error("Upload timed out. Check your connection and try again.")));
      xhr.addEventListener("load", () => {
        const refreshed = xhr.getResponseHeader("X-Refreshed-Token");

        if (refreshed && refreshed !== this.token) {
          this.token = refreshed;
          localStorage.setItem(TOKEN_STORAGE_KEY, refreshed);
        }

        let payload: Record<string, unknown> = {};

        try {
          payload = JSON.parse(xhr.responseText) as Record<string, unknown>;
        } catch {
          // non-JSON body (a proxy error page): fall through with status only
        }

        if (xhr.status < 200 || xhr.status >= 300) {
          reject(
            new ApiError(
              xhr.status,
              typeof payload.code === "string" ? payload.code : "UNKNOWN",
              typeof payload.message === "string"
                ? `Upload rejected by the server: ${payload.message}`
                : `Upload failed: the server answered ${xhr.status}.`
            )
          );
          return;
        }

        if (typeof payload.blobId !== "string") {
          reject(new ApiError(xhr.status, "UNREADABLE_REPLY", "Upload failed: the server's reply could not be read."));
          return;
        }

        resolve(payload as { blobId: string; size: number; expiresAt: string });
      });
      xhr.send(ciphertext);
    });
  }

  async downloadBlob(blobId: string): Promise<ArrayBuffer> {
    const response = await fetch(`/api/blobs/${encodeURIComponent(blobId)}`, {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
    });

    if (!response.ok) {
      throw new ApiError(response.status, response.status === 404 ? "BLOB_NOT_FOUND" : "UNKNOWN", "Attachment unavailable.");
    }

    return response.arrayBuffer();
  }

  // Personal emote/sticker library. The images live on the server (like
  // avatars); sending one into a chat still uses the E2EE attachment path.
  listEmotes(): Promise<{ emotes: EmoteSummary[] }> {
    return this.request("GET", "/me/emotes");
  }

  async uploadEmote(name: string, mimeType: string, bytes: ArrayBuffer): Promise<EmoteSummary> {
    const response = await fetch(`/api/me/emotes?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: {
        "Content-Type": mimeType,
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      },
      body: bytes,
    });

    this.absorbRefreshedToken(response);
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;

    if (!response.ok) {
      throw new ApiError(
        response.status,
        typeof payload.code === "string" ? payload.code : "UNKNOWN",
        typeof payload.message === "string" ? payload.message : `Emote upload failed with status ${response.status}`
      );
    }

    return payload as EmoteSummary;
  }

  async downloadEmote(emoteId: string): Promise<{ bytes: ArrayBuffer; mimeType: string }> {
    const response = await fetch(`/api/me/emotes/${encodeURIComponent(emoteId)}`, {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
    });

    if (!response.ok) {
      throw new ApiError(response.status, response.status === 404 ? "EMOTE_NOT_FOUND" : "UNKNOWN", "Emote unavailable.");
    }

    return {
      bytes: await response.arrayBuffer(),
      mimeType: response.headers.get("content-type") ?? "application/octet-stream",
    };
  }

  // Someone else's emote, by the id they shared by reacting with it.
  async downloadUserEmote(username: string, emoteId: string): Promise<{ bytes: ArrayBuffer; mimeType: string }> {
    const response = await fetch(`/api/users/${encodeURIComponent(username)}/emotes/${encodeURIComponent(emoteId)}`, {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
    });

    if (!response.ok) {
      throw new ApiError(response.status, response.status === 404 ? "EMOTE_NOT_FOUND" : "UNKNOWN", "Emote unavailable.");
    }

    return {
      bytes: await response.arrayBuffer(),
      mimeType: response.headers.get("content-type") ?? "application/octet-stream",
    };
  }

  renameEmote(emoteId: string, name: string): Promise<{ renamed: string; name: string }> {
    return this.request("PATCH", `/me/emotes/${encodeURIComponent(emoteId)}`, { name });
  }

  deleteEmote(emoteId: string): Promise<{ removed: string }> {
    return this.request("DELETE", `/me/emotes/${encodeURIComponent(emoteId)}`);
  }

  // waitMs > 0 long-polls: the server holds the response until mail arrives
  // or the wait elapses, so callers get instant delivery without a stream.
  fetchMessages(
    deviceId: string,
    afterSeq: number,
    options: { waitMs?: number; signal?: AbortSignal } = {}
  ): Promise<{ messages: InboundWireMessage[] }> {
    const wait = options.waitMs && options.waitMs > 0 ? `&waitMs=${options.waitMs}` : "";
    return this.request(
      "GET",
      `/devices/${encodeURIComponent(deviceId)}/messages?afterSeq=${afterSeq}${wait}`,
      undefined,
      options.signal
    );
  }

  ackMessages(deviceId: string, upToSeq: number): Promise<{ deleted: number }> {
    return this.request("DELETE", `/devices/${encodeURIComponent(deviceId)}/messages?upToSeq=${upToSeq}`);
  }
}
