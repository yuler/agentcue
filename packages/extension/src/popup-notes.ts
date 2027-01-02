import { normalizePageKey } from "../../agentcue/src/client/draft-store.ts";
import type { PageDraftRecord } from "../../agentcue/src/client/transport.ts";
import { formatCuePrompt } from "../../agentcue/src/shared/prompt.ts";
import type { StoredCue } from "../../agentcue/src/shared/types.ts";

export interface PopupNotesCallbacks {
  onFocusUrl: (url: string) => void;
  onCopyText: (text: string) => Promise<boolean>;
  onDeleteDraft: (pageKey: string) => Promise<void>;
  onDeleteCue: (cueId: string) => Promise<void>;
}

interface PageOverviewGroup {
  pageKey: string;
  pageUrl: string;
  pageTitle: string;
  draft: PageDraftRecord | null;
  openCues: StoredCue[];
  updatedAt: number;
}

function formatHostPath(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.host}${path}`;
  } catch {
    return rawUrl;
  }
}

function flashBtn(btn: HTMLButtonElement, label = "Copied ✓") {
  const prev = btn.textContent;
  btn.textContent = label;
  setTimeout(() => {
    if (btn.textContent === label) btn.textContent = prev;
  }, 1100);
}

export function buildOverviewGroups(
  drafts: PageDraftRecord[],
  cues: StoredCue[]
): PageOverviewGroup[] {
  const map = new Map<string, PageOverviewGroup>();

  for (const draft of drafts) {
    if (!draft.pins || draft.pins.length === 0) continue;
    map.set(draft.pageKey, {
      pageKey: draft.pageKey,
      pageUrl: draft.pageUrl,
      pageTitle: draft.pageTitle,
      draft,
      openCues: [],
      updatedAt: draft.updatedAt,
    });
  }

  for (const cue of cues) {
    if (cue.status !== "pending" && cue.status !== "acknowledged") continue;
    const key = normalizePageKey(cue.pageUrl);
    const existing = map.get(key);
    if (existing) {
      existing.openCues.push(cue);
      existing.updatedAt = Math.max(existing.updatedAt, cue.updatedAt);
    } else {
      map.set(key, {
        pageKey: key,
        pageUrl: cue.pageUrl,
        pageTitle: cue.pageTitle,
        draft: null,
        openCues: [cue],
        updatedAt: cue.updatedAt,
      });
    }
  }

  return Array.from(map.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function renderPopupNotesOverview(
  listEl: HTMLElement,
  countEl: HTMLElement,
  drafts: PageDraftRecord[],
  cues: StoredCue[],
  callbacks: PopupNotesCallbacks
): void {
  const groups = buildOverviewGroups(drafts, cues);
  const totalItems = groups.reduce(
    (sum, g) => sum + (g.draft?.pins.length ?? 0) + g.openCues.length,
    0
  );
  countEl.textContent = totalItems > 0 ? String(totalItems) : "";
  listEl.textContent = "";

  if (groups.length === 0) {
    const empty = document.createElement("div");
    empty.className = "notes-empty";
    empty.textContent = "No saved drafts or pending Cues across tabs.";
    listEl.appendChild(empty);
    return;
  }

  for (const group of groups) {
    const card = document.createElement("div");
    card.className = "note-item";

    const top = document.createElement("div");
    top.className = "note-item-top";

    const urlBtn = document.createElement("button");
    urlBtn.type = "button";
    urlBtn.className = "note-url-btn";
    urlBtn.title = group.pageUrl;
    urlBtn.textContent = formatHostPath(group.pageUrl);
    urlBtn.addEventListener("click", () => callbacks.onFocusUrl(group.pageUrl));
    top.appendChild(urlBtn);

    const badges = document.createElement("div");
    badges.className = "note-badges";
    if (group.draft && group.draft.pins.length > 0) {
      const b = document.createElement("span");
      b.className = "mini-pill draft";
      b.textContent = `${group.draft.pins.length} draft`;
      badges.appendChild(b);
    }
    const workingCount = group.openCues.filter(
      (c) => c.status === "acknowledged"
    ).length;
    const pendingCount = group.openCues.filter(
      (c) => c.status === "pending"
    ).length;
    if (workingCount > 0) {
      const b = document.createElement("span");
      b.className = "mini-pill working";
      b.textContent = `${workingCount} working`;
      badges.appendChild(b);
    }
    if (pendingCount > 0) {
      const b = document.createElement("span");
      b.className = "mini-pill pending";
      b.textContent = `${pendingCount} pending`;
      badges.appendChild(b);
    }
    top.appendChild(badges);
    card.appendChild(top);

    const previewText =
      group.draft?.pins[0]?.note || group.openCues[0]?.pins[0]?.note || "";
    if (previewText) {
      const preview = document.createElement("div");
      preview.className = "note-preview";
      preview.textContent = previewText;
      card.appendChild(preview);
    }

    const actions = document.createElement("div");
    actions.className = "note-actions";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "mini-btn";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", () => {
      const chunks: string[] = [];
      if (group.draft && group.draft.pins.length > 0) {
        chunks.push(
          formatCuePrompt({
            pageUrl: group.draft.pageUrl,
            pageTitle: group.draft.pageTitle,
            pins: group.draft.pins.map((p, idx) => ({
              index: idx + 1,
              note: p.note,
              context: p.context,
            })),
          })
        );
      }
      for (const cue of group.openCues) {
        chunks.push(formatCuePrompt(cue));
      }
      if (chunks.length === 0) return;
      void callbacks.onCopyText(chunks.join("\n---\n\n")).then((ok) => {
        if (ok) flashBtn(copyBtn);
      });
    });
    actions.appendChild(copyBtn);

    if (group.draft) {
      const delDraftBtn = document.createElement("button");
      delDraftBtn.type = "button";
      delDraftBtn.className = "mini-btn danger";
      delDraftBtn.textContent = "Clear draft";
      delDraftBtn.addEventListener("click", () => {
        void callbacks.onDeleteDraft(group.pageKey);
      });
      actions.appendChild(delDraftBtn);
    }

    if (pendingCount > 0) {
      const cancelCueBtn = document.createElement("button");
      cancelCueBtn.type = "button";
      cancelCueBtn.className = "mini-btn danger";
      cancelCueBtn.textContent =
        pendingCount > 1 ? `Cancel (${pendingCount})` : "Cancel Cue";
      cancelCueBtn.addEventListener("click", () => {
        const pendingIds = group.openCues
          .filter((c) => c.status === "pending")
          .map((c) => c.id);
        void Promise.all(pendingIds.map((id) => callbacks.onDeleteCue(id)));
      });
      actions.appendChild(cancelCueBtn);
    }

    card.appendChild(actions);
    listEl.appendChild(card);
  }
}
