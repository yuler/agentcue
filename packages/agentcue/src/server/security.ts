import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { CuePayload } from "../shared/types.ts";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export const MAX_PINS = 50;

function normalizeHostToken(value: string): string {
  return value.trim().toLowerCase().replace(/^\[|\]$/g, "");
}

export function isLoopbackHost(
  hostname: string,
  allowedHosts?: string[]
): boolean {
  const lower = hostname.trim().toLowerCase();
  if (LOOPBACK_HOSTS.has(lower)) return true;
  const bare = normalizeHostToken(lower);
  if (LOOPBACK_HOSTS.has(bare)) return true;
  if (allowedHosts && allowedHosts.length > 0) {
    for (const candidate of allowedHosts) {
      if (candidate && normalizeHostToken(candidate) === bare) {
        return true;
      }
    }
  }
  return false;
}

export function isAllowedHost(
  hostHeader: string | undefined,
  allowedHosts?: string[]
): boolean {
  if (!hostHeader) return false;
  const raw = hostHeader.trim();
  if (!raw || /[/?#@\\\s]/.test(raw)) return false;
  if (raw.toLowerCase() === "::1") return true;
  try {
    const parsed = new URL(`http://${raw}`);
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      (parsed.pathname !== "/" && parsed.pathname !== "") ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return false;
    }
    return isLoopbackHost(parsed.hostname, allowedHosts);
  } catch {
    return false;
  }
}

export function isAllowedOrigin(
  originHeader: string,
  allowedOrigins?: string[],
  allowedHosts?: string[]
): boolean {
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed === "null" || /\s/.test(trimmed)) return false;
  const normalized = trimmed.replace(/\/+$/, "");

  if (allowedOrigins && allowedOrigins.length > 0) {
    for (const candidate of allowedOrigins) {
      if (candidate && candidate.trim().replace(/\/+$/, "") === normalized) {
        return true;
      }
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      (parsed.pathname !== "/" && parsed.pathname !== "") ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return false;
    }

    if (
      parsed.protocol === "chrome-extension:" ||
      parsed.protocol === "moz-extension:"
    ) {
      return (
        Boolean(parsed.hostname) &&
        /^[a-zA-Z0-9_-]+$/.test(parsed.hostname) &&
        normalized === `${parsed.protocol}//${parsed.host}`
      );
    }

    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return (
        normalized === parsed.origin &&
        isLoopbackHost(parsed.hostname, allowedHosts)
      );
    }

    return false;
  } catch {
    return false;
  }
}

export function buildCorsHeaders(origin?: string): Record<string, string> {
  if (!origin) {
    return { Vary: "Origin" };
  }
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, X-Agentcue-Token, Mcp-Session-Id",
    Vary: "Origin",
  };
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  corsHeaders?: Record<string, string>
) {
  res.writeHead(status, {
    ...corsHeaders,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

export function readJsonBody(
  req: IncomingMessage,
  maxBytes = 512_000
): Promise<unknown> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf-8");
        resolveBody(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON payload"));
      }
    });
    req.on("error", reject);
  });
}

export function parseRequestUrl(req: IncomingMessage): URL | null {
  try {
    return new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  } catch {
    return null;
  }
}

export function extractRequestToken(
  req: IncomingMessage,
  urlObj: URL
): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string") {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match && match[1].trim()) return match[1].trim();
  }
  const headerToken = req.headers["x-agentcue-token"];
  if (typeof headerToken === "string" && headerToken.trim()) {
    return headerToken.trim();
  }
  const queryToken = urlObj.searchParams.get("token");
  if (queryToken && queryToken.trim()) {
    return queryToken.trim();
  }
  return undefined;
}

export function verifyToken(
  provided: string | undefined,
  expected: string
): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function validateCuePayload(raw: unknown): CuePayload {
  if (!isPlainRecord(raw)) {
    throw new Error("Cue body must be a JSON object");
  }
  const obj = raw;
  if (!Array.isArray(obj.pins) || obj.pins.length === 0) {
    throw new Error("Cue must contain at least one Pin");
  }
  if (obj.pins.length > MAX_PINS) {
    throw new Error(`Cue cannot contain more than ${MAX_PINS} Pins`);
  }
  if (
    obj.projectRoot !== undefined &&
    typeof obj.projectRoot !== "string"
  ) {
    throw new Error('Cue "projectRoot" must be a string');
  }
  if (obj.channel !== undefined && typeof obj.channel !== "string") {
    throw new Error('Cue "channel" must be a string');
  }
  if (typeof obj.channel === "string" && obj.channel.trim().length > 120) {
    throw new Error('Cue "channel" must be at most 120 characters');
  }
  for (const pin of obj.pins) {
    if (!isPlainRecord(pin)) throw new Error("Invalid Pin entry");
    const p = pin;
    if (typeof p.note !== "string" || !p.note.trim()) {
      throw new Error("Every Pin requires a non-empty note");
    }
    if (!isPlainRecord(p.context)) {
      throw new Error("Every Pin requires DOM context");
    }
    const ctx = p.context;
    for (const key of [
      "tagName",
      "selector",
      "breadcrumb",
      "textExcerpt",
      "outerHTML",
    ] as const) {
      if (typeof ctx[key] !== "string") {
        throw new Error(`Pin context requires string "${key}"`);
      }
    }
    if (!isPlainRecord(ctx.boundingBox)) {
      throw new Error("Pin context requires a boundingBox object");
    }
    for (const dim of ["x", "y", "width", "height"] as const) {
      const val = ctx.boundingBox[dim];
      if (typeof val !== "number" || !Number.isFinite(val)) {
        throw new Error(`Pin context boundingBox.${dim} must be a finite number`);
      }
    }
    if (!isPlainRecord(ctx.computedStyles)) {
      throw new Error("Pin context requires a computedStyles object");
    }
    for (const [styleKey, styleVal] of Object.entries(ctx.computedStyles)) {
      if (typeof styleVal !== "string") {
        throw new Error(`Pin context computedStyles["${styleKey}"] must be a string`);
      }
    }
    if (ctx.sourceHint !== undefined && typeof ctx.sourceHint !== "string") {
      throw new Error('Pin context "sourceHint" must be a string');
    }
    if (
      ctx.componentStack !== undefined &&
      typeof ctx.componentStack !== "string"
    ) {
      throw new Error('Pin context "componentStack" must be a string');
    }
  }
  return {
    pageUrl: typeof obj.pageUrl === "string" ? obj.pageUrl : "/",
    pageTitle: typeof obj.pageTitle === "string" ? obj.pageTitle : "",
    ...(typeof obj.projectRoot === "string" && obj.projectRoot.trim()
      ? { projectRoot: obj.projectRoot.trim() }
      : {}),
    ...(typeof obj.channel === "string" && obj.channel.trim()
      ? { channel: obj.channel.trim() }
      : {}),
    pins: obj.pins as CuePayload["pins"],
  };
}
