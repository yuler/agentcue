export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PinContext {
  tagName: string;
  selector: string;
  breadcrumb: string;
  outerHTML: string;
  textExcerpt: string;
  computedStyles: Record<string, string>;
  boundingBox: BoundingBox;
  sourceHint?: string;
  componentStack?: string;
}

export type PinStatus = "pending" | "acknowledged" | "resolved" | "dismissed";
export type CueStatus = "pending" | "acknowledged" | "resolved" | "dismissed";

export interface PinPayload {
  index: number;
  note: string;
  context: PinContext;
}

export interface CuePayload {
  pageUrl: string;
  pageTitle: string;
  projectRoot?: string;
  channel?: string;
  pins: PinPayload[];
}

export interface StoredPin extends PinPayload {
  id: string;
  status: PinStatus;
  summary?: string;
  reason?: string;
  updatedAt: number;
}

export interface StoredCue {
  id: string;
  sessionId: string;
  pageOrigin: string;
  pageUrl: string;
  pageTitle: string;
  projectRoot?: string;
  channel?: string;
  status: CueStatus;
  pins: StoredPin[];
  summary?: string;
  reason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CueSession {
  id: string;
  pageOrigin: string;
  projectRoot?: string;
  channel?: string;
  lastPageUrl: string;
  lastPageTitle: string;
  pendingCount: number;
  acknowledgedCount: number;
  totalCues: number;
  updatedAt: number;
}

export interface ActiveWatcher {
  id: string;
  channel: string;
  label: string;
  origin?: string;
  projectRoot?: string;
  connectedAt: number;
}

export interface DaemonState {
  version: string;
  port: number;
  sessions: CueSession[];
  watchers: ActiveWatcher[];
  cues: StoredCue[];
  pendingCount: number;
  acknowledgedCount: number;
}

export interface DaemonHealth {
  ok: true;
  service: "agentcue";
  version: string;
  port: number;
  pid: number;
}

export type ServerEvent =
  | { type: "state"; state: DaemonState }
  | { type: "cue:created"; cue: StoredCue }
  | { type: "cue:updated"; cue: StoredCue }
  | { type: "cue:deleted"; cueId: string }
  | { type: "session:updated"; session: CueSession }
  | { type: "watchers:updated"; watchers: ActiveWatcher[] };
