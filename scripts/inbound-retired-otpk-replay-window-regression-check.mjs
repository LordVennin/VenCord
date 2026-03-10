import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const apiPort = Number(process.env.RETIRED_OTPK_API_PORT ?? 3501);
const webPort = Number(process.env.RETIRED_OTPK_WEB_PORT ?? 3500);
const apiBaseUrl = `http://127.0.0.1:${apiPort}`;
const webBaseUrl = `http://127.0.0.1:${webPort}`;

function spawnServer(command, args, extraEnv) {
  return spawn(command, args, {
    stdio: "inherit",
    env: { ...process.env, ...extraEnv },
  });
}

async function waitForOk(url, label) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 30_000) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // booting
    }
    await delay(250);
  }
  throw new Error(`Timeout waiting for ${label} at ${url}`);
}

async function runRegression() {
  const apiProcess = spawnServer("node", ["--experimental-strip-types", "apps/api/src/index.ts"], {
    HOST: "127.0.0.1",
    PORT: String(apiPort),
  });
  const webProcess = spawnServer("node", ["--experimental-strip-types", "apps/web/server.ts"], {
    HOST: "127.0.0.1",
    PORT: String(webPort),
    API_BASE_URL: apiBaseUrl,
  });

  const children = [apiProcess, webProcess];

  try {
    await waitForOk(`${apiBaseUrl}/health`, "api");
    await waitForOk(`${webBaseUrl}/login`, "web");

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(`${webBaseUrl}/login`, { waitUntil: "domcontentloaded" });

      const result = await page.evaluate(async () => {
        if (typeof deriveResponderSessionFromInboundPrekeyEnvelope !== "function") {
          throw new Error("deriveResponderSessionFromInboundPrekeyEnvelope is not available");
        }

        const conversationId = "conv-retired-otpk";
        const localDeviceId = "local-device-1";
        const remoteDeviceId = "remote-device-1";
        const senderFingerprint = "sender-fingerprint-1";
        const signedPrekeyKeyId = 44;
        const oneTimePrekeyKeyId = 7;
        const senderEphemeral = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
        const senderEphemeralRaw = await crypto.subtle.exportKey("raw", senderEphemeral.publicKey);
        const senderEphemeralPublicKey = btoa(String.fromCharCode(...new Uint8Array(senderEphemeralRaw)));

        const localSignedPrekey = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
        const localSignedPrekeyPrivateJwk = await crypto.subtle.exportKey("jwk", localSignedPrekey.privateKey);

        const localOtpk = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
        const localOtpkPrivateJwk = await crypto.subtle.exportKey("jwk", localOtpk.privateKey);

        saveLocalPrekeyMaintenanceState(localDeviceId, {
          signedPrekey: { keyId: signedPrekeyKeyId },
          signedPrekeyPrivateById: {
            [String(signedPrekeyKeyId)]: {
              privateKeyJwk: localSignedPrekeyPrivateJwk,
              generatedAt: new Date().toISOString(),
            },
          },
          oneTimePrekeyPrivateById: {
            [String(oneTimePrekeyKeyId)]: {
              privateKeyJwk: localOtpkPrivateJwk,
              retiredAt: new Date().toISOString(),
              retirementReason: "inbound_prekey_session_established",
            },
          },
          updatedAt: new Date().toISOString(),
        });

        const candidateSession = {
          stage: "established",
          handshakeId: "hs-retired-otpk",
          ratchet: { keyEpoch: 0, sendCounter: 0, receiveCounter: 1, skippedMessageKeys: {} },
          prekeyRecord: {
            mode: "inbound-envelope",
            algorithm: "x25519",
            recipientDeviceId: remoteDeviceId,
            signedPrekeyKeyId,
            oneTimePrekeyKeyId,
            claimId: "",
            senderEphemeralPublicKey,
          },
        };

        const envelope = {
          keySessionRef: "hs-retired-otpk:epoch:0:spk:44:otpk:7",
          aad: { messageId: "m-retired-otpk-1" },
          metadata: {
            prekeySession: true,
            prekeyAlgorithm: "x25519",
            senderEphemeralPublicKey,
            signedPrekeyKeyId,
            oneTimePrekeyKeyId,
            prekeyMetadataVersion: 1,
            prekey: {
              metadataVersion: 1,
              algorithm: "x25519",
              senderEphemeralPublicKey,
              signedPrekeyKeyId,
              oneTimePrekeyKeyId,
              claimId: "claim-1",
              establishedSession: {
                metadataVersion: 1,
                algorithm: "x25519",
                senderEphemeralPublicKey,
                signedPrekeyKeyId,
                oneTimePrekeyKeyId,
              },
            },
          },
        };

        const originalReadStoredHandshakeSession = readStoredHandshakeSession;

        try {
          readStoredHandshakeSession = async () => candidateSession;
          const firstResult = await deriveResponderSessionFromInboundPrekeyEnvelope(
            conversationId,
            localDeviceId,
            remoteDeviceId,
            senderFingerprint,
            envelope,
            "queue_replay"
          );

          readStoredHandshakeSession = async () => null;
          let secondError = null;
          try {
            await deriveResponderSessionFromInboundPrekeyEnvelope(
              conversationId,
              localDeviceId,
              remoteDeviceId,
              senderFingerprint,
              envelope,
              "queue_replay"
            );
          } catch (error) {
            secondError = {
              message: error instanceof Error ? error.message : String(error),
              debugReason:
                error && typeof error.inboundPrekeyDebugReason === "string" ? error.inboundPrekeyDebugReason : "",
            };
          }

          return {
            firstReturnedCandidate: Boolean(firstResult && firstResult.handshakeId === candidateSession.handshakeId),
            secondError,
          };
        } finally {
          readStoredHandshakeSession = originalReadStoredHandshakeSession;
        }
      });

      if (!result.firstReturnedCandidate) {
        throw new Error("Expected retired OTPK replay-window path to reuse established session candidate.");
      }

      if (!result.secondError) {
        throw new Error("Expected fallback recovery error when no compatible established session exists.");
      }

      if (result.secondError.debugReason !== "retired_otpk_replay_window") {
        throw new Error(`Expected debugReason=retired_otpk_replay_window, got ${result.secondError.debugReason || "<empty>"}`);
      }

      console.log("Retired OTPK replay-window regression passed: compatible session re-used; fallback tagged when no match exists.");
    } finally {
      await browser.close();
    }
  } finally {
    for (const child of children) {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
    }
  }
}

runRegression().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
