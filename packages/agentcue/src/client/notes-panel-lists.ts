import { formatCuePrompt } from "../shared/prompt.ts";
import type { StoredCue } from "../shared/types.ts";
import type { ActivePin } from "./dom.ts";

export interface NotesListCallbacks {
  onFocusDraft: (pinId: string) => void;
  onDeleteDraft: (pinId: string) => void;
  onDeleteCue: (cueId: string) => void;
  onReopenCue: (cue: StoredCue) => void;
  onCopyText: (text: string) => Promise<boolean>;
  onFlashButton: (btn: HTMLButtonElement, text?: string) => void;
  onSwitchToDraft: () => void;
}

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}

function formatCueStatusLabel(status: StoredCue["status"]): string {
  if (status === "acknowledged") return "Working";
  if (status === "resolved") return "Resolved";
  if (status === "dismissed") return "Dismissed";
  return "Pending";
}

export function renderDraftList(
  body: HTMLDivElement,
  draftPins: ActivePin[],
  projectRoot: string | undefined,
  callbacks: NotesListCallbacks
): void {
  if (draftPins.length === 0) {
    const empty = document.createElement("div");
    empty.className = "notes-empty";
    empty.textContent =
      "No draft notes on this page. Click any element to pin a note.";
    body.appendChild(empty);
    return;
  }

  draftPins.forEach((pin, idx) => {
    const card = document.createElement("div");
    card.className = "notes-card clickable";
    card.addEventListener("click", (e) => {
      e.stopPropagation();
      callbacks.onFocusDraft(pin.id);
    });

    const top = document.createElement("div");
    top.className = "notes-card-top";
    const meta = document.createElement("div");
    meta.className = "notes-card-meta";
    const numBadge = document.createElement("span");
    numBadge.className = "notes-badge draft";
    numBadge.textContent = `#${idx + 1}`;
    meta.appendChild(numBadge);
    if (pin.detached || !pin.el || !pin.el.isConnected) {
      const det = document.createElement("span");
      det.className = "notes-badge detached";
      det.textContent = "Detached";
      meta.appendChild(det);
    }
    const sel = document.createElement("span");
    sel.className = "notes-card-sel";
    sel.textContent = pin.context.sourceHint || pin.context.selector;
    meta.appendChild(sel);
    top.appendChild(meta);
    card.appendChild(top);

    const noteEl = document.createElement("div");
    noteEl.className = "notes-card-text";
    noteEl.textContent = pin.note || "(empty note)";
    card.appendChild(noteEl);

    const actions = document.createElement("div");
    actions.className = "notes-card-actions";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "notes-mini-btn";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const md = formatCuePrompt({
        pageUrl: window.location.href,
        pageTitle: document.title,
        ...(projectRoot ? { projectRoot } : {}),
        pins: [{ index: 1, note: pin.note, context: pin.context }],
      });
      void callbacks.onCopyText(md).then((ok) => {
        if (ok) callbacks.onFlashButton(copyBtn);
      });
    });

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "notes-mini-btn danger";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      callbacks.onDeleteDraft(pin.id);
    });

    actions.appendChild(copyBtn);
    actions.appendChild(delBtn);
    card.appendChild(actions);
    body.appendChild(card);
  });
}

export function renderSubmittedList(
  body: HTMLDivElement,
  pageCues: StoredCue[],
  highlightCueId: string | null,
  canDeleteCue: boolean,
  callbacks: NotesListCallbacks
): void {
  if (pageCues.length === 0) {
    const empty = document.createElement("div");
    empty.className = "notes-empty";
    empty.textContent = "No submitted Cues on this page yet.";
    body.appendChild(empty);
    return;
  }

  for (const cue of pageCues) {
    const card = document.createElement("div");
    card.className = `notes-card${highlightCueId === cue.id ? " highlighted" : ""}`;

    const top = document.createElement("div");
    top.className = "notes-card-top";
    const meta = document.createElement("div");
    meta.className = "notes-card-meta";
    const badge = document.createElement("span");
    badge.className = `notes-badge ${cue.status}`;
    badge.textContent = formatCueStatusLabel(cue.status);
    meta.appendChild(badge);
    if (cue.channel) {
      const ch = document.createElement("span");
      ch.textContent = cue.channel;
      meta.appendChild(ch);
    }
    const time = document.createElement("span");
    time.textContent = formatRelativeTime(cue.updatedAt || cue.createdAt);
    top.appendChild(meta);
    top.appendChild(time);
    card.appendChild(top);

    for (const pin of cue.pins) {
      const line = document.createElement("div");
      line.className = "notes-card-text";
      line.textContent = `#${pin.index} ${pin.note}`;
      card.appendChild(line);
      if (pin.summary || pin.reason) {
        const pReply = document.createElement("div");
        pReply.className = "notes-reply";
        pReply.textContent = pin.summary || pin.reason || "";
        card.appendChild(pReply);
      }
    }

    if (cue.summary || cue.reason) {
      const reply = document.createElement("div");
      reply.className = "notes-reply";
      reply.textContent =
        cue.status === "dismissed"
          ? `Dismissed: ${cue.reason}`
          : cue.summary || cue.reason || "";
      card.appendChild(reply);
    }

    const actions = document.createElement("div");
    actions.className = "notes-card-actions";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "notes-mini-btn";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void callbacks.onCopyText(formatCuePrompt(cue)).then((ok) => {
        if (ok) callbacks.onFlashButton(copyBtn);
      });
    });

    const reopenBtn = document.createElement("button");
    reopenBtn.type = "button";
    reopenBtn.className = "notes-mini-btn";
    reopenBtn.textContent = "Re-open";
    reopenBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      callbacks.onReopenCue(cue);
      callbacks.onSwitchToDraft();
    });

    actions.appendChild(copyBtn);
    actions.appendChild(reopenBtn);

    if (canDeleteCue) {
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "notes-mini-btn danger";
      delBtn.textContent = cue.status === "pending" ? "Cancel" : "Delete";
      delBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        callbacks.onDeleteCue(cue.id);
      });
      actions.appendChild(delBtn);
    }

    card.appendChild(actions);
    body.appendChild(card);
  }
}
