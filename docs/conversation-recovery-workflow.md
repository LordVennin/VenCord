# Conversation Recovery Workflow (Low-Churn, Conflict-Avoiding)

This playbook rebuilds the conversation/sidebar work as four focused PRs from a fresh `main` baseline to avoid merge churn.

## Preconditions

- Ensure your local has the latest remote refs.
- Do **not** continue from a previously conflicted topic branch.
- Keep each PR scoped to one concern and one file (except where listed).

```bash
git fetch origin --prune
git checkout -B main origin/main
```

## Conflict-avoidance conventions (apply in all PRs)

- No opportunistic formatting in `apps/web/index.html`.
- Insert helpers next to related existing helpers (avoid global reshuffles).
- Do not touch auth/device flows unless strictly required for the specific concern.

---

## PR A — API only: `GET /conversations/summaries`

### Branch

```bash
git checkout -b recovery/pr-a-api-conversation-summaries origin/main
```

### Scope (only)

- `apps/api/src/index.ts`
- Add or verify only `GET /conversations/summaries` behavior.

### Targeted checks

```bash
pnpm --filter @vencord/api test
```

### Commit and PR

```bash
git add apps/api/src/index.ts
git commit -m "api: add conversations summaries endpoint"
```

PR description rollback note format:

- `Rollback: revert <COMMIT_SHA_FROM_THIS_PR>`

### Merge

- Merge PR A to `main` before starting PR B.

---

## PR B — Web server proxy only: `/conversations/summaries`

### Branch (rebased on updated main)

```bash
git fetch origin --prune
git checkout -B main origin/main
git checkout -b recovery/pr-b-web-proxy-conversation-summaries
```

### Scope (only)

- `apps/web/server.ts`
- Proxy `/conversations/summaries` only.

### Targeted checks

```bash
pnpm --filter @vencord/web test || true
pnpm --filter @vencord/web start
# manual smoke: GET /conversations/summaries reaches API through web server
```

### Commit and PR

```bash
git add apps/web/server.ts
git commit -m "web: proxy conversations summaries endpoint"
```

PR description rollback note format:

- `Rollback: revert <COMMIT_SHA_FROM_THIS_PR>`

### Merge

- Merge PR B to `main` before starting PR C.

---

## PR C — Client data source only: remove local roster cache

### Branch (rebased on updated main)

```bash
git fetch origin --prune
git checkout -B main origin/main
git checkout -b recovery/pr-c-web-server-authoritative-sidebar-list
```

### Scope (only)

- `apps/web/index.html`
- Remove local conversation roster cache usage.
- Ensure list repopulates from server-authoritative summaries.
- Remove `conversation_list_v1` dependence.

### Targeted checks

```bash
pnpm --filter @vencord/web start
# browser smoke:
# 1) reload app
# 2) existing conversations repopulate from server
# 3) no conversation_list_v1 read/write dependency remains
```

### Commit and PR

```bash
git add apps/web/index.html
git commit -m "web: remove local conversation roster cache dependency"
```

PR description rollback note format:

- `Rollback: revert <COMMIT_SHA_FROM_THIS_PR>`

### Merge

- Merge PR C to `main` before starting PR D.

---

## PR D — Client UX only: immediate sidebar entry behavior

### Branch (rebased on updated main)

```bash
git fetch origin --prune
git checkout -B main origin/main
git checkout -b recovery/pr-d-web-immediate-sidebar-ux
```

### Scope (only)

- `apps/web/index.html`
- Immediate sidebar UX via `directConversationTarget` / `sidebarConversations` only.

### Targeted checks

```bash
pnpm --filter @vencord/web start
# browser smoke:
# 1) start new conversation
# 2) sidebar entry appears immediately
```

### Commit and PR

```bash
git add apps/web/index.html
git commit -m "web: show immediate sidebar entry for direct conversation target"
```

PR description rollback note format:

- `Rollback: revert <COMMIT_SHA_FROM_THIS_PR>`

### Merge

- Merge PR D to `main`.

---

## Final verification checklist (after A-D are merged)

Run from fresh `main` and validate end-to-end:

```bash
git fetch origin --prune
git checkout -B main origin/main
pnpm --filter @vencord/api test
pnpm --filter @vencord/web start
```

Validate:

1. Fresh user can start a conversation and see sidebar entry immediately.
2. Existing conversations repopulate from server after reload.
3. No `conversation_list_v1` localStorage dependence remains.

## PR template snippet (recommended)

Use this in every PR body:

```md
## Scope
- [single concern summary]

## Validation
- [commands + smoke steps]

## Rollback
- Revert commit: `<COMMIT_SHA_FROM_THIS_PR>`
```
