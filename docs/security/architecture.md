# Security Architecture

## Overview
This document defines high-level trust boundaries, encryption domains, key lifecycle expectations, and metadata policy.

## Trust Boundaries
The system is partitioned into the following trust boundaries:

- **Client**: user-controlled application instance on desktop/mobile/web.
- **API gateway**: edge layer that terminates client TLS, authenticates requests, and applies request policy.
- **Chat service**: message routing, fan-out, persistence, and moderation pipeline.
- **File service**: attachment upload/download pipeline and object storage access control.
- **Key directory service**: publication/discovery of public keys and key state used by clients.

Each boundary is treated as a separate security principal. Access between boundaries must be authenticated, authorized, and logged.

## Encryption Domains

### DM text/files
- Direct-message text and files are **end-to-end encrypted (E2EE)**.
- Encryption/decryption of DM payload content occurs only on authorized client devices.
- Services may handle encrypted blobs and delivery metadata but should not require plaintext DM content.

### Server chats
- Server/channel chats are **transport encrypted (TLS)** between client and infrastructure.
- Payloads are available to server-side services required for routing, moderation, and storage.
- The architecture may support **future optional E2EE channels** for specific server contexts with explicit UX and key-management flows.

## Key Lifecycle

### Generation
- Clients generate long-term identity keys and per-conversation/per-session encryption keys using platform cryptographic APIs.
- Strong randomness and modern algorithms are required.

### Storage
- Private keys remain on client devices and are stored using OS-protected secure storage where available.
- Public keys and key metadata are published to the key directory service.

### Rotation
- Keys are rotated on schedule and on risk events (device change, suspected compromise, policy updates).
- Rotation events are propagated through signed key updates and client rekey workflows.

### Revocation
- Compromised or retired keys are marked revoked in the key directory service.
- Clients must refuse revoked keys for new sessions and trigger re-verification/rekey as needed.

### Multi-device handling
- Each device has a distinct device key bound to the user identity.
- New devices require authenticated enrollment and key publication.
- Device removal or loss triggers device-key revocation and session invalidation.

## Metadata Policy

### What the server can see
- Account identifiers and device identifiers required for authentication/routing.
- Message envelope metadata (e.g., sender, recipient/channel, timestamps, delivery status).
- Attachment object metadata required for transfer, storage, abuse prevention, and quota/accounting.
- Operational security signals for abuse, reliability, and incident response.

### What the server cannot see
- Plaintext content of DM text messages and DM file payloads protected by E2EE.
- Client private encryption keys.
- Plaintext of any future E2EE channel payloads once enabled.

Metadata collection should be minimized to operational necessity and retained according to policy, compliance requirements, and privacy commitments.
