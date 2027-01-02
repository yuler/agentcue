import type {
  CuePayload,
  DaemonState,
  PinContext,
  ServerEvent,
  StoredCue,
} from "../shared/types.ts";
import type { FrameworkHints } from "./extract.ts";

export interface PersistedDraftPin {
  id: string;
  relX: number;
  relY: number;
  note: string;
  context: PinContext;
}

export interface PageDraftRecord {
  pageKey: string;
  pageUrl: string;
  pageTitle: string;
  pins: PersistedDraftPin[];
  updatedAt: number;
}

export interface DraftStorageAdapter {
  loadPageDraft: (pageKey: string) => Promise<PageDraftRecord | null>;
  savePageDraft: (record: PageDraftRecord) => Promise<void>;
  deletePageDraft: (pageKey: string) => Promise<void>;
  subscribeExternalChange?: (
    listener: (pageKey: string, record: PageDraftRecord | null) => void
  ) => () => void;
}

export interface SiteActivationOption {
  origin: string;
  isLocalhost: boolean;
  isAllowed: () => boolean;
  setAllowed: (allowed: boolean) => Promise<boolean>;
}

export interface CueDispatchResult {
  ok: boolean;
  status: number;
  cueId?: string;
  cue?: StoredCue;
  error?: string;
}

export interface BridgeTransportHandlers {
  onOpen: () => void;
  onEvent: (event: ServerEvent) => void;
  onError: () => void;
}

export interface BridgeTransport {
  sendCue: (payload: CuePayload) => Promise<CueDispatchResult>;
  deleteCue?: (cueId: string) => Promise<{ ok: boolean; error?: string }>;
  subscribeEvents: (handlers: BridgeTransportHandlers) => () => void;
  requestHealthCheck?: () => void;
  queueOfflineCue?: (
    payload: CuePayload
  ) => Promise<{ ok: boolean; queuedCount: number }>;
  getOfflineQueueCount?: () => Promise<number>;
  syncOfflineCues?: () => Promise<{ synced: number; remaining: number }>;
  subscribeOfflineQueue?: (listener: (count: number) => void) => () => void;
}

export interface MountOverlayOptions {
  transport?: BridgeTransport;
  projectRoot?: string;
  startActive?: boolean;
  shadowMode?: "open" | "closed";
  requireTrustedSend?: boolean;
  resolveFrameworkHints?: (el: Element) => FrameworkHints | undefined;
  hideLauncherWhenIdle?: boolean;
  onActiveChange?: (active: boolean) => void;
  draftStorage?: DraftStorageAdapter | null;
  siteActivation?: SiteActivationOption;
}

export interface OverlayInstance {
  togglePickMode: () => void;
  setActive: (next: boolean) => void;
  isActive: () => boolean;
  setHideLauncherWhenIdle: (next: boolean) => void;
  handleUrlChange?: () => void;
  syncSiteState?: () => void;
  destroy: () => void;
}

export const STORAGE_TOKEN_KEY = "agentcue:bridge-token";

function readBrowserStoredToken(): string | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const url = new URL(window.location.href);
    const paramToken = url.searchParams.get("agentcue_token")?.trim();
    if (paramToken) {
      try {
        sessionStorage.setItem(STORAGE_TOKEN_KEY, paramToken);
      } catch {
        // ignore storage errors
      }
      return paramToken;
    }
  } catch {
    // ignore URL errors
  }
  try {
    const stored =
      sessionStorage.getItem(STORAGE_TOKEN_KEY)?.trim() ||
      localStorage.getItem(STORAGE_TOKEN_KEY)?.trim();
    if (stored) return stored;
  } catch {
    // ignore storage errors
  }
  return undefined;
}

export function createHttpBridgeTransport(
  getOrigin: string | (() => string),
  getToken?: string | (() => string | undefined)
): BridgeTransport {
  const resolveOrigin = () =>
    (typeof getOrigin === "function" ? getOrigin() : getOrigin).replace(
      /\/+$/,
      ""
    );
  const resolveToken = () => {
    if (typeof getToken === "function") return getToken();
    if (typeof getToken === "string") return getToken;
    if (typeof window !== "undefined") {
      const globalToken = (window as Window & { __AGENTCUE_TOKEN__?: string })
        .__AGENTCUE_TOKEN__?.trim();
      if (globalToken) return globalToken;
      return readBrowserStoredToken();
    }
    return undefined;
  };

  return {
    async sendCue(payload: CuePayload): Promise<CueDispatchResult> {
      const token = resolveToken();
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (token) {
        headers["X-Agentcue-Token"] = token;
      }
      const res = await fetch(`${resolveOrigin()}/api/cues`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as {
        cueId?: string;
        cue?: StoredCue;
        error?: string;
      };
      return {
        ok: res.ok && Boolean(data.cueId),
        status: res.status,
        cueId: data.cueId,
        cue: data.cue,
        error: data.error,
      };
    },
    async deleteCue(cueId: string): Promise<{ ok: boolean; error?: string }> {
      const token = resolveToken();
      const headers: Record<string, string> = {};
      if (token) {
        headers["X-Agentcue-Token"] = token;
      }
      try {
        const res = await fetch(
          `${resolveOrigin()}/api/cues/${encodeURIComponent(cueId)}`,
          { method: "DELETE", headers }
        );
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
        };
        return { ok: res.ok && Boolean(data.ok), error: data.error };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Network error",
        };
      }
    },
    subscribeEvents(handlers: BridgeTransportHandlers): () => void {
      const token = resolveToken();
      const eventsUrl = token
        ? `${resolveOrigin()}/api/events?token=${encodeURIComponent(token)}`
        : `${resolveOrigin()}/api/events`;
      const es = new EventSource(eventsUrl);
      es.onopen = () => handlers.onOpen();
      es.onmessage = (msg) => {
        try {
          const event = JSON.parse(msg.data) as ServerEvent;
          handlers.onEvent(event);
        } catch {
          // ignore malformed frames
        }
      };
      es.onerror = () => handlers.onError();
      return () => es.close();
    },
  };
}

export interface ServerStateSnapshot {
  serverState: DaemonState | null;
  submittedCues: StoredCue[];
}

export function upsertSubmittedCue(
  cues: StoredCue[],
  cue: StoredCue
): StoredCue[] {
  const idx = cues.findIndex((c) => c.id === cue.id);
  if (idx === -1) return [...cues, cue];
  const next = cues.slice();
  next[idx] = cue;
  return next;
}

export function applyServerEvent(
  snapshot: ServerStateSnapshot,
  event: ServerEvent
): {
  snapshot: ServerStateSnapshot;
  pinsChanged: boolean;
  statusChanged: boolean;
  resolvedSummary?: string;
} {
  if (event.type === "state") {
    return {
      snapshot: {
        serverState: event.state,
        submittedCues: Array.isArray(event.state.cues) ? event.state.cues : [],
      },
      pinsChanged: true,
      statusChanged: true,
    };
  }
  if (event.type === "cue:created") {
    return {
      snapshot: {
        ...snapshot,
        submittedCues: upsertSubmittedCue(snapshot.submittedCues, event.cue),
      },
      pinsChanged: true,
      statusChanged: false,
    };
  }
  if (event.type === "cue:updated") {
    return {
      snapshot: {
        ...snapshot,
        submittedCues: upsertSubmittedCue(snapshot.submittedCues, event.cue),
      },
      pinsChanged: true,
      statusChanged: false,
      ...(event.cue.status === "resolved"
        ? {
            resolvedSummary: event.cue.summary
              ? `Resolved ✓ · ${event.cue.summary}`
              : "Cue resolved ✓",
          }
        : {}),
    };
  }
  if (event.type === "cue:deleted") {
    return {
      snapshot: {
        ...snapshot,
        submittedCues: snapshot.submittedCues.filter(
          (c) => c.id !== event.cueId
        ),
      },
      pinsChanged: true,
      statusChanged: false,
    };
  }
  if (event.type === "watchers:updated") {
    return {
      snapshot: {
        ...snapshot,
        serverState: snapshot.serverState
          ? { ...snapshot.serverState, watchers: event.watchers }
          : null,
      },
      pinsChanged: false,
      statusChanged: true,
    };
  }
  return { snapshot, pinsChanged: false, statusChanged: false };
}
