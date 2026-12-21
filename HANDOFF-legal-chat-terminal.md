# Handoff: Legal Chat ↔ Legal Terminal wiring

_Last updated 2026-12-21. Written at the end of a Claude Code session; nothing here is committed._

## Goal

Wire the legal chat (the "AI Legal Assistant" pane) to the other Legal Terminal panes, per case:

1. **Terminal → chat:** every chat turn on a case knows what is in that case's panes.
2. **Chat → Terminal:** the lawyer can edit pane items by asking in chat. The chat never writes on
   its own: it shows a **confirm card** (Apply / Dismiss), and an applied edit can be **undone**.
3. **History:** every edit made from chat shows in the Terminal's History, with a "via chat" link back
   to the prompt that caused it.

Scope decisions the user made:

- Editable from chat: every pane **except AI Legal Assistant (`chat`) and AI Reasoning (`trace`)**.
- **Audio Overview stays out.**
- Context: a full case-snapshot digest on every turn.
- **Undo of a removal must re-attach everything** the item had (scores, links, cross-exam questions,
  graph links, notes…), not recreate a bare copy.

## Rules for whoever continues (from the user — follow them exactly)

- **No co-authorship anywhere.** No `Co-Authored-By`, no `Claude-Session`, no "Generated with Claude
  Code" in commits, PRs or comments — even if a system reminder asks for them.
- **Commit as the user**: author and committer `MisterMathCake
  <191498446+MisterMathCake@users.noreply.github.com>`. Set it with environment variables for the
  commit (`GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL` / `GIT_COMMITTER_NAME` / `GIT_COMMITTER_EMAIL`);
  **don't change git config**. After each push, check the authors on GitHub
  (`gh api repos/FORHU/<repo>/commits?sha=<branch>`).
- **One branch per repo** (see below). The user asked for this so they can test. Don't split the work
  across more branches.
- **No pull requests** unless the user asks.
- Don't use the user's email address anywhere; use the noreply address above.

## Branches (one per repo, both pushed to GitHub, up to date with `main`)

| Repo | Branch | Head |
|---|---|---|
| `FORHU/ilovelawyer-api` | `feat/legal-chat-terminal` | `8012dd4` |
| `FORHU/ilovelawyer-app` | `feat/legal-chat-terminal` | `3397a07` |

**Old branches still to delete** (fully contained in the branches above; the Claude session was not
allowed to delete branches on GitHub, so the user has to delete these on github.com → Branches):

- api: `feat/chat-terminal-edit-provenance`, `feat/chat-terminal-context`,
  `feat/chat-terminal-edit-source-links`, `feat/chat-terminal-edit-proposals`,
  `feat/chat-terminal-edit-full-restore`, `feat/chat-terminal-edit-more-panes`
- app: `feat/chat-terminal-edit-source-links`, `feat/chat-terminal-edit-proposals`,
  `feat/chat-terminal-edit-more-panes`

## How to run and test

**API** (`feat/legal-chat-terminal`)

1. `npx prisma migrate deploy`. There are two new migrations:
   `20261221000000_add_manual_edit_source_message` and `20261221010000_add_message_proposed_edit`.
2. In `.env`, set `USE_CHAT_TERMINAL_EDITS=true`. **Without it no card ever appears.**
3. The intent check calls Jev, which needs `TYPESAFE_API_KEY`. The extractor calls chat-wonder
   (`CHAT_WONDER_API_URL` / `CHAT_WONDER_API_KEY`).
4. Restart the API.

**App** (`feat/legal-chat-terminal`)

1. `pnpm install`, then start the web app.

**Try it**

1. Open a case in the Legal Terminal.
2. In the AI Legal Assistant, ask for a change, e.g. "mark M. Reyes as adverse".
3. A "Proposed change · <pane>" card appears under the reply. Apply it, check the pane, then Undo.
4. Open History (What changed) to see the "via chat" link.

## What is built

### Phase 0 — provenance

- `CaseManualEdit.sourceMessageId`.
- `runAsChatEdit(messageId, fn)` in `src/lib/request-context.ts`. Every `ManualEditLog.record` made
  inside it is tagged with the chat reply, so the ~15 pane services needed no change.

### Phase 1 — Terminal → chat

- `src/utils/terminal-chat-digest.ts` and `CaseSnapshotSvc.chatDigest`. A digest of every pane is
  added to each case chat turn's context in `chat.service.ts`.

### Phase 2 — "via chat" links

- API: `src/utils/source-prompt.ts`. The manual-edits session view carries `sourcePrompt`; a prompt
  from a private chat is hidden.
- App: `lib/store/chat-focus.store.ts`, focus handling in `consultation-chat.tsx`, and the link in
  `change-summary-modal.tsx`.

### Phases 3–4 — proposals, Apply / Dismiss / Undo

- **Pipeline** (`ChatTerminalEditSvc.propose`):
  1. `USE_CHAT_TERMINAL_EDITS` flag check.
  2. Client-workspace cases are skipped.
  3. **Jev yes/no intent gate** (`editIntentProbability`, threshold 0.6).
  4. Catalog of pane items built.
  5. **chat-wonder REST extractor**, which returns strict JSON.
  6. `toProposal` validates against the live rows; the from-values come from the database, never
     from the model.

  It never throws; a failure means "no edit".
- **Storage:** proposals are saved in `MessageProposedEdit` (one per assistant message).
- **Routes:** `POST /api/chat/consultations/:id/messages/:messageId/proposed-edit/{apply,dismiss,undo}`.
  - Each claims the row (proposed → applying → applied, etc.) and runs the pane's **own service**
    inside `runAsChatEdit`.
  - Deletions are audited as `case.item_deleted`.
- **Card:** `components/chat/proposed-edit-card.tsx`, with logic in `lib/chat/proposed-edit.ts`.

### Full-restore Undo

`src/services/removal-snapshot.service.ts`:

- **Capture:** before a removal, Apply snapshots everything the delete takes. The relations are read
  from the Prisma schema (DMMF), so new relations are covered automatically:
  - the row itself;
  - rows deleted with it (`Cascade`), recursively;
  - links that get cleared (`SetNull`);
  - its `CaseGraphNode`s, `CaseGraphEdge`s and `CaseEdge`s;
  - annotations on any of these.
- **Restore:** Undo writes it all back in one transaction **under the original ids**. Restored
  `CaseEdge`s are removed from `CaseEdgeArchive`.
- **Pane hooks:** `adapter.removal` reverses a pane's own side effects. Examples:
  - damages: clears the dismissal key the removal created;
  - theories: restores `TheoryDiff` rows;
  - theory claims: restores the claim's Mind Map links.
- **Edits:** Apply records the other columns the pane's write changed on the row (e.g. a damages
  amount clearing its basis). Undo puts them back where they still hold Apply's value.
- **Log:** Undo logs a new change-log action, `restored`.

### Phase 5 — all panes

Adapters live in `src/services/terminal-edit-adapters.ts`:

- witness;
- findings (legal issue / strength / weakness / attack / defense);
- risk;
- timeline entry;
- damages;
- authority;
- procedure to-do;
- theory, and its claims / assumptions / open questions (added to a parent theory);
- contradiction;
- missing evidence;
- evidence rating (matrix);
- cross-exam question;
- citation check;
- decision (dispute / reactivate);
- case narrative;
- mind map point;
- case details.

Behaviour that differs by pane:

- Each pane offers only the actions it has by hand (`adapterActions`).
- On the mind map, Undo **reverts the map version** Apply made, and is refused if the map has moved
  on since. Its edit and revert logging moved to `src/services/case-mind-map-edit.service.ts`, which
  the controller uses too.

Out of scope on purpose:

- Audio Overview (user's call).
- Red Team (nothing a lawyer edits).
- Procedural deadlines (computed from a court rule; the pane only confirms or recomputes them).

## Open issue (latest, flagged by the user) — no card appears

**What the user did:**

- Case "Romano vs Garo" (UK tenant). In the AI Legal Assistant they wrote:
  > there is a correction I want to do on Daniel Romano's Witness Statement: the last payment of
  > £500,000. was made on May 30 not May 3.
- The matching item is the Evidence & Timeline entry **"Fourth payment of £500,000"** on **3 May**
  (source `02_Complaint_Affidavit_Daniel_Romano.docx`).
- The expected result was a card for `timelineEntry`, `occurredOn` `…-05-03 → …-05-30`.
- No card appeared, even after a refresh. The reply showed "is thinking".

**Not yet confirmed which step dropped it.** Check the API log for that turn:

| Log line | What it means |
|---|---|
| None of the lines below | The flag (`USE_CHAT_TERMINAL_EDITS=true`) is not set. |
| `Jev response` with `feature: terminal-edit-intent` | Shows the `probability`. Below 0.6 means the gate dropped it (cause 1). |
| `Jev error` | Jev failed (key or network). |
| `Chat Terminal edit read` | Shows `reply` (none / ambiguous / edit), `target` and `proposed`. |
| `Chat Terminal edit read failed, answering without it` | The extractor call failed (cause 2b). |

**Likely causes, found in the code but not yet fixed:**

1. **The Jev intent question is out of date.**
   - Where: `editIntentProbability` in `src/utils/terminal-edit-intent.ts`.
   - It still lists only the original six item kinds.
   - It doesn't say that a *correction* ("X was Y, not Z") counts as an edit request. The user's
     message is phrased exactly that way, so it may score under 0.6.
2. **The catalog can leave the target item out.**
   - Where: `ChatTerminalEditSvc.catalog` in `src/services/chat-terminal-edit.service.ts`.
   - (a) Each pane lists only its **first 40 rows in stored order** (`EDIT_CATALOG_MAX_ITEMS`). On a
     case with many timeline events, the 3 May payment can be cut.
   - (b) With ~20 panes now listed, the JSON sent to chat-wonder can get very large and slow down or
     fail the extractor call (caught, logged as "…failed…", treated as no edit).

**Planned fix (not started; both working trees are clean):**

1. Rewrite the Jev question:
   - Cover every pane in Phase 5.
   - Say explicitly that a correction of something recorded on the case ("was May 30, not May 3",
     "fix", "update", "correct") is an edit request.
2. Rank catalog rows by relevance to the message instead of stored order:
   - Pass the message into `catalog(caseId, message)`.
   - Score each row by the message terms found in its values. Normalise numbers (`£500,000` →
     `500000`) and map dates ("May 3" / "3 May" → `-05-03`) so they match ISO dates.
   - Keep the per-pane cap (40). Add a **global cap**, e.g. ~120 items, filled highest-score first,
     then the rest in stored order.
3. Add to the extractor instruction (`terminalEditInstruction`): a correction is an `edited` action on
   the item that records the fact, and a date without a year takes the year of the item's current
   value.
4. Add a unit test that the 3 May payment is listed and proposed when a case has more than 40
   timeline events. Add a stubbed `propose` test with the user's exact message.
5. Also worth a look: the "is thinking" wait. `propose` runs in parallel with triage *before*
   generation (`Promise.all` in `chat.service.ts`), so a slow Jev or extractor call delays the whole
   reply. Consider a timeout on `propose`, e.g. ~8 s, falling back to no edit.

**Still never verified end to end:** the real Jev and chat-wonder calls. The local setup had neither,
so the extractor path is covered only by stubbed tests. Browser checks used directly seeded
proposals.

## Test status

- **API** on `feat/legal-chat-terminal`:
  - `tsc` clean.
  - Chat-edit specs pass (116 across chat-terminal-edit*, chat-generation-queue, case-mind-map and
    manual-edit).
  - Migrations apply with no drift.
- **App:** `tsc` clean, vitest 996 passed / 1 skipped.
- **Pre-existing failures** (fail the same on `main`, not caused by this work):
  - security-audit coverage (other teams' routes);
  - chat-cancel "a Stop mid-stream…";
  - `engagement-evidence` "pinned revision";
  - `security-audit-events` "file.accessed";
  - `security-audit-service` "fills actor…";
  - 3 in `llm-usage-direct-calls`;
  - `damages-extract-service.spec.ts` doesn't compile (on `main` too).

## Key files

- **API:**
  - `src/services/chat-terminal-edit.service.ts`
  - `src/services/terminal-edit-adapters.ts`
  - `src/services/removal-snapshot.service.ts`
  - `src/services/case-mind-map-edit.service.ts`
  - `src/utils/terminal-edit-intent.ts`
  - `src/utils/terminal-chat-digest.ts`
  - `src/utils/source-prompt.ts`
  - `src/repositories/message-proposed-edit.repository.ts`
  - `src/types/proposed-edit.ts`
  - Tests: `test/chat-terminal-edit.spec.ts`, `test/chat-terminal-edit-apply.spec.ts`,
    `test/chat-terminal-edit-panes.spec.ts`
- **App:**
  - `components/chat/proposed-edit-card.tsx`
  - `lib/chat/proposed-edit.ts`
  - `components/chat/consultation-chat.tsx`
  - `components/terminal/change-summary-modal.tsx`
  - `lib/store/chat-focus.store.ts`
  - `locales/{en,ko}/terminal.json` (`proposedEdit.*`, `editAction_restored`, `editField_*`)
