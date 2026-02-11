# Threat Model

## Scope
This document describes the high-level threat model for VenCord messaging and file-sharing flows.

## Assets
The system protects the following primary assets:

- **Message content**: the plaintext body of direct and group chat messages.
- **Attachment content**: files, media, and any binary payload shared in chats.
- **Keys**: long-term identity keys, session keys, and any key material used for message/file encryption.
- **Account credentials**: passwords, tokens, recovery secrets, and authentication factors.
- **Server metadata**: routing information, timestamps, sender/recipient identifiers, and operational logs.

## Actors
The following actors are considered in scope:

- **Honest users**: users who follow expected product behavior.
- **Malicious users**: users attempting abuse, spam, fraud, or unauthorized data access.
- **Compromised server**: a server component controlled by an attacker.
- **Network attacker**: an adversary capable of eavesdropping, tampering, replaying, or blocking network traffic.
- **Stolen device**: a previously trusted client device that is physically lost or stolen.

## Threats
Representative threats include:

- **Man-in-the-middle (MITM)**: interception/modification of traffic between clients and services.
- **Replay**: retransmission of previously captured protocol messages to trigger unintended actions.
- **Key compromise**: theft or leakage of identity/session keys enabling decryption or impersonation.
- **Impersonation**: an attacker sending messages or performing actions as another identity.
- **Attachment exfiltration**: unauthorized extraction of uploaded files, including through server compromise or leaked URLs.
- **Abuse/spam**: high-volume unsolicited messaging, harassment, and automated abuse at account or network scale.

## Security Goals
The security architecture aims to provide:

1. **Confidentiality of DM content** in transit and at rest where end-to-end encryption is enabled.
2. **Integrity and authenticity** for message delivery and sender identity.
3. **Resistance to passive/active network attacks** through authenticated transport and protocol hardening.
4. **Containment of key compromise impact** via key separation, rotation, and revocation support.
5. **Account and device security controls** for credential theft and stolen-device response.
6. **Operational abuse controls** to mitigate spam and malicious automation.
7. **Metadata minimization** while preserving reliability, moderation, and legal/compliance obligations.

## Non-Goals
The model explicitly does **not** guarantee:

- Protection against a fully compromised endpoint actively controlled by malware.
- Absolute metadata secrecy from infrastructure required to route/store messages.
- Recovery of confidentiality for content exposed before key compromise is detected.
- Guaranteed prevention of screenshots, copy/paste leaks, or user-initiated re-sharing.
- Elimination of all abuse; only reduction and containment are targeted.
