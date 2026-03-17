/**
 * @rankigi/sdk — Node.js SDK
 *
 * Non-blocking. Errors are never thrown; they are logged via `onError`
 * callback (if provided) and silently swallowed. This ensures RANKIGI
 * observability never impacts your agent's critical path.
 *
 * Usage:
 *   import { Rankigi } from "@rankigi/sdk";
 *
 *   const rankigi = new Rankigi({
 *     apiKey: process.env.RANKIGI_API_KEY!,
 *     agentId: process.env.RANKIGI_AGENT_ID!,
 *   });
 *
 *   await rankigi.trackToolCall("web_search", { query }, result);
 */

import { createHash, sign, createPrivateKey, createCipheriv, randomBytes } from "crypto";

// ── Types ─────────────────────────────────────────────────────────────────

export interface RankigiOptions {
  /** Ingest API key (from /dashboard/keys). */
  apiKey: string;
  /** Agent UUID (from /dashboard/agents). */
  agentId: string;
  /** Base URL of your RANKIGI deployment. Defaults to https://rankigi.com */
  baseUrl?: string;
  /** Optional error callback — called when a tracking call fails silently. */
  onError?: (err: Error) => void;
  /** Base64 Ed25519 private key (pkcs8) for passport signing. */
  signingKey?: string;
  /** Passport UUID for event signing. */
  passportId?: string;
  /** AES-256 key (64-char hex string) for Intent Chain encryption. */
  intentKey?: string;
}

export type Severity = "info" | "warn" | "critical";

export interface TrackOptions {
  severity?: Severity;
  /** Agent reasoning text — encrypted with intentKey before transmission. */
  intent?: string;
}

interface IngestPayload {
  agent_id:     string;
  action:       string;
  tool?:        string;
  severity:     Severity;
  payload:      Record<string, unknown>;
  passport_id?: string;
  signature?:   string;
  intent?: {
    reasoning:   string;
    intent_hash: string;
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────

function sha256(value: unknown): string {
  const str = typeof value === "string" ? value : JSON.stringify(value);
  return createHash("sha256").update(str, "utf8").digest("hex");
}

function truncate(value: unknown, maxLen = 8192): string {
  const str = typeof value === "string" ? value : JSON.stringify(value);
  return str.length > maxLen ? str.slice(0, maxLen) + "…[truncated]" : str;
}

function encryptAesGcm(plaintext: string, keyHex: string): { packed: string; hash: string } {
  const key = Buffer.from(keyHex, "hex");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const packed = `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("base64")}`;
  const hash = createHash("sha256").update(packed, "utf8").digest("hex");
  return { packed, hash };
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalJson).join(",") + "]";
  }
  const sorted = Object.keys(value as Record<string, unknown>).sort();
  const pairs = sorted.map(
    (k) => JSON.stringify(k) + ":" + canonicalJson((value as Record<string, unknown>)[k]),
  );
  return "{" + pairs.join(",") + "}";
}

// ── SDK Class ─────────────────────────────────────────────────────────────

export class Rankigi {
  private readonly apiKey:     string;
  private readonly agentId:    string;
  private readonly baseUrl:    string;
  private readonly onError?:   (err: Error) => void;
  private readonly signingKey?: string;
  private readonly passportId?: string;
  private readonly intentKey?:  string;

  constructor({ apiKey, agentId, baseUrl = "https://rankigi.com", onError, signingKey, passportId, intentKey }: RankigiOptions) {
    this.apiKey     = apiKey;
    this.agentId    = agentId;
    this.baseUrl    = baseUrl.replace(/\/$/, "");
    this.onError    = onError;
    this.signingKey = signingKey;
    this.passportId = passportId;
    this.intentKey  = intentKey;
  }

  /**
   * Track a tool call made by the agent.
   *
   * @param tool   Name of the tool (e.g. "web_search", "bash", "send_email")
   * @param input  Tool input — will be SHA-256 hashed before transmission
   * @param output Tool output — will be SHA-256 hashed before transmission
   */
  async trackToolCall(
    tool:   string,
    input:  unknown,
    output: unknown,
    opts?:  TrackOptions
  ): Promise<void> {
    await this.track("tool_call", tool, {
      tool,
      input_hash:  sha256(input),
      output_hash: sha256(output),
      input_size:  typeof input  === "string" ? input.length  : JSON.stringify(input).length,
      output_size: typeof output === "string" ? output.length : JSON.stringify(output).length,
    }, opts?.severity ?? "info", opts?.intent);
  }

  /**
   * Track a final agent output/response.
   *
   * @param output The agent's output — hashed before transmission
   */
  async trackAgentOutput(output: unknown, opts?: TrackOptions): Promise<void> {
    await this.track("response_generated", null, {
      output_hash:   sha256(output),
      output_preview: truncate(output, 256),
    }, opts?.severity ?? "info");
  }

  /**
   * Track an error that occurred during agent execution.
   *
   * @param error The error to track
   */
  async trackError(error: Error | unknown, opts?: TrackOptions): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    const stack   = error instanceof Error ? (error.stack ?? "") : "";
    await this.track("error", null, {
      error_type:    error instanceof Error ? error.constructor.name : "UnknownError",
      error_message: message,
      error_hash:    sha256(message + stack),
    }, opts?.severity ?? "warn");
  }

  /**
   * Track a custom event with arbitrary metadata.
   *
   * @param actionType  Your custom action identifier
   * @param metadata    Arbitrary key-value metadata
   */
  async trackCustomEvent(
    actionType: string,
    metadata:   Record<string, unknown>,
    opts?:      TrackOptions
  ): Promise<void> {
    await this.track(actionType, null, metadata, opts?.severity ?? "info");
  }

  /**
   * Track a tool call with intent reasoning (convenience wrapper).
   *
   * @param tool    Name of the tool
   * @param input   Tool input — will be SHA-256 hashed
   * @param output  Tool output — will be SHA-256 hashed
   * @param intent  Agent reasoning text — encrypted before transmission
   * @param opts    Optional severity override
   */
  async trackWithIntent(
    tool:   string,
    input:  unknown,
    output: unknown,
    intent: string,
    opts?:  TrackOptions
  ): Promise<void> {
    await this.trackToolCall(tool, input, output, { ...opts, intent });
  }

  // ── Private ─────────────────────────────────────────────────────────────

  private async track(
    action:   string,
    tool:     string | null,
    payload:  Record<string, unknown>,
    severity: Severity,
    intent?:  string
  ): Promise<void> {
    const body: IngestPayload = {
      agent_id: this.agentId,
      action,
      severity,
      payload: {
        ...payload,
        _sdk: "rankigi-node/1.0.0",
        _ts:  new Date().toISOString(),
      },
    };
    if (tool) body.tool = tool;

    // Encrypt intent reasoning if intentKey is configured and intent provided
    if (this.intentKey && intent) {
      try {
        const { packed, hash } = encryptAesGcm(intent, this.intentKey);
        body.intent = { reasoning: packed, intent_hash: hash };
      } catch (err) {
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }

    // Sign event with passport key if configured
    if (this.signingKey && this.passportId) {
      try {
        const signingPayload = canonicalJson({
          agent_id: this.agentId,
          action,
          tool: tool ?? null,
          payload: body.payload,
          occurred_at: body.payload._ts,
        });
        const privateKey = createPrivateKey({
          key: Buffer.from(this.signingKey, "base64"),
          format: "der",
          type: "pkcs8",
        });
        const sig = sign(null, Buffer.from(signingPayload, "utf8"), privateKey);
        body.passport_id = this.passportId;
        body.signature = sig.toString("base64");
      } catch (err) {
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }

    try {
      const res = await fetch(`${this.baseUrl}/api/ingest`, {
        method:  "POST",
        headers: {
          "Content-Type":  "application/json",
          "Authorization": `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`RANKIGI ingest ${res.status}: ${text.slice(0, 200)}`);
      }
    } catch (err) {
      // Never propagate — observability must not break the agent's critical path
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }
}

// ── Default export ────────────────────────────────────────────────────────

export default Rankigi;
