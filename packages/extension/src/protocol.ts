import type { FrameworkHints } from "../../agentcue/src/client/extract.ts";
import type {
  CueDispatchResult,
  PageDraftRecord,
} from "../../agentcue/src/client/transport.ts";
import {
  sanitizeComponentStack,
  sanitizeSourceHint,
} from "../../agentcue/src/shared/prompt.ts";
import type {
  CuePayload,
  DaemonState,
  ServerEvent,
  StoredCue,
} from "../../agentcue/src/shared/types.ts";

export const DEFAULT_BRIDGE_ORIGIN = "http://localhost:4318";
export const STORAGE_SETTINGS_KEY = "agentcue:extension-settings";
export const STORAGE_OFFLINE_QUEUE_KEY = "agentcue:offline-cue-queue";
export const STORAGE_DRAFTS_KEY = "agentcue:page-drafts";
export const SSE_PORT_NAME = "agentcue-sse";
export const DEFAULT_SSE_HEARTBEAT_TIMEOUT_MS = 25_000;

/** Read-only DOM events for extracting optional MAIN-world framework hints (never carries commands). */
export const HINT_REQUEST_EVENT = "__agentcue_hint_req__";
export const HINT_RESPONSE_EVENT = "__agentcue_hint_res__";

export interface ExtensionSettings {
  bridgeOrigin: string;
  bridgeToken: string;
  enabled: boolean;
  showFloatingBar: boolean;
  autoSyncOffline: boolean;
  allowedOrigins: string[];
}

export const DEFAULT_EXTENSION_SETTINGS: ExtensionSettings = {
  bridgeOrigin: DEFAULT_BRIDGE_ORIGIN,
  bridgeToken: "",
  enabled: true,
  showFloatingBar: true,
  autoSyncOffline: false,
  allowedOrigins: [],
};

export interface OfflineQueuedCue {
  id: string;
  payload: CuePayload;
  queuedAt: number;
}

export type SsePortMessage =
  | { type: "sse:open"; bridgeOrigin: string }
  | { type: "sse:event"; event: ServerEvent }
  | { type: "sse:error" };

export type TabCommandMessage =
  | { type: "ext:boot"; bridgeOrigin: string; showFloatingBar?: boolean }
  | { type: "ext:get-state" }
  | { type: "ext:url-changed"; url: string }
  | {
      type: "ext:sync-settings";
      enabled: boolean;
      showFloatingBar: boolean;
      bridgeOrigin: string;
      allowedOrigins?: string[];
    };

export type RuntimeRequestMessage =
  | { type: "ext:toggle-tab"; tabId: number; tabUrl?: string }
  | { type: "ext:tab-state"; tabId: number; tabUrl?: string }
  | {
      type: "ext:update-settings";
      enabled?: boolean;
      showFloatingBar?: boolean;
      autoSyncOffline?: boolean;
      allowedOrigins?: string[];
      tabId?: number;
      tabUrl?: string;
    }
  | {
      type: "ext:set-site-enabled";
      origin: string;
      allowed: boolean;
      tabId?: number;
      tabUrl?: string;
    }
  | { type: "ext:active-changed"; active: boolean }
  | { type: "ext:embedded-detected"; embeddedSource: EmbeddedSdkSource }
  | { type: "ext:send-cue"; payload: CuePayload }
  | { type: "ext:delete-cue"; cueId: string }
  | { type: "ext:check-sse" }
  | { type: "ext:queue-offline-cue"; payload: CuePayload }
  | { type: "ext:get-offline-queue" }
  | { type: "ext:sync-offline-cues" }
  | { type: "ext:check-bridge"; bridgeOrigin?: string; bridgeToken?: string }
  | { type: "ext:get-all-notes" }
  | { type: "ext:save-page-draft"; record: PageDraftRecord }
  | { type: "ext:delete-page-draft"; pageKey: string }
  | { type: "ext:focus-or-open-url"; url: string };

export type EmbeddedSdkSource = "vite" | "script" | "sdk";

export interface TabStateResult {
  injectable: boolean;
  active: boolean;
  embedded: boolean;
  embeddedSource?: EmbeddedSdkSource;
  enabled: boolean;
  showFloatingBar: boolean;
  autoSyncOffline: boolean;
  isLocalhost?: boolean;
  siteAllowed?: boolean;
  pageOrigin?: string;
}

export interface AllNotesResult {
  drafts: PageDraftRecord[];
}

export interface TabToggleResult {
  ok: boolean;
  active: boolean;
  embedded?: boolean;
  embeddedSource?: EmbeddedSdkSource;
  disabled?: boolean;
  error?: string;
}

export interface BridgeHealthResult {
  ok: boolean;
  bridgeOrigin: string;
  state?: DaemonState;
  error?: string;
}

/**
 * Strictly validates and bounds untrusted framework hints extracted from the
 * page's MAIN world. Never trusts arbitrary object prototypes, path traversal,
 * or prompt injection strings.
 */
export function sanitizeFrameworkHints(raw: unknown): FrameworkHints {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object") return {};
  const obj = parsed as Record<string, unknown>;
  const sourceHint = sanitizeSourceHint(obj.sourceHint);
  const componentStack = sanitizeComponentStack(obj.componentStack);
  return {
    ...(sourceHint ? { sourceHint } : {}),
    ...(componentStack ? { componentStack } : {}),
  };
}

export function isValidCuePayload(raw: unknown): raw is CuePayload {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.pageUrl !== "string" || typeof obj.pageTitle !== "string") {
    return false;
  }
  if (
    obj.projectRoot !== undefined &&
    typeof obj.projectRoot !== "string"
  ) {
    return false;
  }
  if (obj.channel !== undefined && typeof obj.channel !== "string") {
    return false;
  }
  if (!Array.isArray(obj.pins) || obj.pins.length === 0) return false;
  for (const pin of obj.pins) {
    if (!pin || typeof pin !== "object") return false;
    const p = pin as Record<string, unknown>;
    if (typeof p.note !== "string" || !p.note.trim()) return false;
    if (!p.context || typeof p.context !== "object") return false;
  }
  return true;
}

export function normalizeBridgeOrigin(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_BRIDGE_ORIGIN;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_BRIDGE_ORIGIN;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  const withScheme = hasScheme ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return DEFAULT_BRIDGE_ORIGIN;
    }
    if (!isLocalhostUrl(parsed.origin)) {
      return DEFAULT_BRIDGE_ORIGIN;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return DEFAULT_BRIDGE_ORIGIN;
  }
}

export function normalizeBridgeToken(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u001f\u007f]+/g, "").trim();
}

export function buildBridgeAuthHeaders(
  token?: string
): Record<string, string> {
  const clean = normalizeBridgeToken(token);
  if (!clean) return {};
  return {
    Authorization: `Bearer ${clean}`,
    "X-Agentcue-Token": clean,
  };
}

export function extractSiteOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function normalizeAllowedOrigins(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const origin = extractSiteOrigin(item);
    if (origin && !isLocalhostUrl(origin)) {
      seen.add(origin);
    }
  }
  return Array.from(seen);
}

export function isSiteAutoEnabled(
  rawUrl: string | undefined,
  settings: Pick<ExtensionSettings, "allowedOrigins">
): boolean {
  if (!rawUrl) return false;
  if (isLocalhostUrl(rawUrl)) return true;
  const origin = extractSiteOrigin(rawUrl);
  if (!origin) return false;
  return settings.allowedOrigins.includes(origin);
}

export function normalizeSettings(raw: unknown): ExtensionSettings {
  if (!raw || typeof raw !== "object") {
    return {
      ...DEFAULT_EXTENSION_SETTINGS,
      allowedOrigins: [...DEFAULT_EXTENSION_SETTINGS.allowedOrigins],
    };
  }
  const obj = raw as Record<string, unknown>;
  return {
    bridgeOrigin: normalizeBridgeOrigin(obj.bridgeOrigin),
    bridgeToken: normalizeBridgeToken(obj.bridgeToken ?? obj.token),
    enabled:
      typeof obj.enabled === "boolean"
        ? obj.enabled
        : DEFAULT_EXTENSION_SETTINGS.enabled,
    showFloatingBar:
      typeof obj.showFloatingBar === "boolean"
        ? obj.showFloatingBar
        : DEFAULT_EXTENSION_SETTINGS.showFloatingBar,
    autoSyncOffline:
      typeof obj.autoSyncOffline === "boolean"
        ? obj.autoSyncOffline
        : DEFAULT_EXTENSION_SETTINGS.autoSyncOffline,
    allowedOrigins: normalizeAllowedOrigins(obj.allowedOrigins),
  };
}

export function isLocalhostUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return (
      u.hostname === "localhost" ||
      u.hostname === "127.0.0.1" ||
      u.hostname === "[::1]" ||
      u.hostname.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

export function isInjectableTabUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    return (
      u.protocol === "http:" ||
      u.protocol === "https:" ||
      u.protocol === "file:"
    );
  } catch {
    return false;
  }
}

export async function sendCueToBridge(
  bridgeOrigin: string,
  payload: CuePayload,
  token?: string
): Promise<CueDispatchResult> {
  const origin = normalizeBridgeOrigin(bridgeOrigin);
  try {
    const res = await fetch(`${origin}/api/cues`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...buildBridgeAuthHeaders(token),
      },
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
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : "Network error",
    };
  }
}

export async function deleteCueFromBridge(
  bridgeOrigin: string,
  cueId: string,
  token?: string
): Promise<{ ok: boolean; status: number; error?: string }> {
  const origin = normalizeBridgeOrigin(bridgeOrigin);
  if (!cueId || typeof cueId !== "string") {
    return { ok: false, status: 400, error: "Invalid Cue ID" };
  }
  try {
    const res = await fetch(
      `${origin}/api/cues/${encodeURIComponent(cueId)}`,
      {
        method: "DELETE",
        headers: {
          ...buildBridgeAuthHeaders(token),
        },
      }
    );
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
    };
    return {
      ok: res.ok && Boolean(data.ok),
      status: res.status,
      error: data.error,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : "Network error",
    };
  }
}

export async function fetchBridgeState(
  bridgeOrigin: string,
  token?: string
): Promise<BridgeHealthResult> {
  const origin = normalizeBridgeOrigin(bridgeOrigin);
  try {
    const res = await fetch(`${origin}/api/state`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...buildBridgeAuthHeaders(token),
      },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) {
      return {
        ok: false,
        bridgeOrigin: origin,
        error: `HTTP ${res.status}`,
      };
    }
    const state = (await res.json()) as DaemonState;
    return { ok: true, bridgeOrigin: origin, state };
  } catch (err) {
    return {
      ok: false,
      bridgeOrigin: origin,
      error: err instanceof Error ? err.message : "Offline",
    };
  }
}

export async function consumeSseResponse(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: ServerEvent) => void,
  opts?: { onActivity?: () => void }
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      opts?.onActivity?.();
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const rawBlock = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");

        const dataLines: string[] = [];
        for (const line of rawBlock.split(/\r?\n/)) {
          if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length > 0) {
          try {
            const parsed = JSON.parse(dataLines.join("\n")) as ServerEvent;
            onEvent(parsed);
          } catch {
            // ignore malformed JSON frames
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
