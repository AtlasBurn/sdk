
/**
 * AtlasBurn Forensic SDK - v1.9.3 (Universal Support)
 * 
 * THE 4 LAWS OF SDK SAFETY:
 * 1. Never crash host app
 * 2. Never block host request
 * 3. Never leak secrets
 * 4. Always fail silently
 */

export interface AtlasBurnSDKOptions {
  apiKey: string;    
  authToken?: string; 
  projectId?: string; 
  ingestUrl?: string; 
  gateUrl?: string;
  batchSize?: number;
  maxQueueSize?: number;
  metadata?: AtlasBurnMetadata;
  debug?: boolean;
  /** How long one guardrail gate check may take before failing open. Default 2500ms. */
  gateTimeoutMs?: number;
  /** How long a gate decision is reused per feature before re-checking. Default 10000ms;
   *  0 checks before every call. Stale decisions (up to 60s) are served while a
   *  background refresh runs, so most AI calls never wait on the gate. */
  gateCacheMs?: number;
  /** While a feature is throttled, minimum gap between its AI calls. Default 2000ms. */
  throttleSpacingMs?: number;
  /** While throttled, the longest a call may wait for its slot; deeper queues get a
   *  blocked response instead of stalling. Default 10000ms. */
  throttleMaxWaitMs?: number;
  /** Operator hook for capture/gate anomalies — e.g. a provider usage-format change
   *  that would otherwise silently record $0, or a dropped flush/gate call. Fired
   *  out-of-band; wrapped so it never throws into the host (Law 1). Wire it to your
   *  monitoring to break the silence of Law 4. (SEC-002 #3) */
  onError?: (info: AtlasBurnDiagnostic) => void;
}

/** A capture/gate anomaly surfaced via `options.onError` (and a `debug` log). */
export interface AtlasBurnDiagnostic {
  stage: 'capture_json_failed' | 'capture_stream_failed' | 'zero_usage' | 'zero_usage_stream' | 'gate_error' | 'flush_failed';
  url?: string;
  model?: string;
  error?: unknown;
}

export interface AtlasBurnMetadata {
  featureId?: string; 
  userTier?: string;  
  environment?: string;
  sdkVersion?: string;
  /** Default run for every call from this process (e.g. one agent run per process). */
  runId?: string;
  /** Default conditions for every call, e.g. { model: "opus", prompt: "v2", env: "staging" }. */
  tags?: Record<string, string | number | boolean>;
}

const SDK_VERSION = "1.13.0";

/**
 * I1 — hosts auto-detected by the fetch patch. `url.includes(p)` match, so these
 * are substrings (handles regional/subdomain variants like
 * `my-resource.openai.azure.com` and `bedrock-runtime.us-east-1.amazonaws.com`).
 * Kept in sync with the proxy's PROVIDER_MAP — see docs/integration-matrix.md.
 * NOTE: Azure/Vertex/Bedrock are SDK-detectable here but can NOT be transparently
 * proxied (deployment-scoped URLs / OAuth+project paths / SigV4 signing).
 * Vertex AI is NOT in this list: it is matched by host AND path in isVertexModelCall().
 */
export const AI_PATTERNS: string[] = [
  "api.openai.com",
  "api.anthropic.com",
  "generativelanguage.googleapis.com",
  // I1 additions:
  "openai.azure.com",       // Azure OpenAI (deployment-scoped; SDK-only)
  "openrouter.ai",
  "api.cohere.com", "api.cohere.ai",
  "api.mistral.ai",
  "api.groq.com",
  "api.together.xyz", "api.together.ai",
  "api.deepseek.com",
  "api.x.ai",
  "bedrock-runtime",        // AWS Bedrock (token counts via response headers; best-effort)
];

/**
 * Vertex AI. Its hosts are `{location}-aiplatform.googleapis.com` (regional),
 * `aiplatform.googleapis.com` (global / express mode) and
 * `aiplatform.{us|eu}.rep.googleapis.com` (multi-region). There is no
 * `vertexai.googleapis.com` — the pattern used before 1.11.2 never matched real traffic.
 * The same hosts also serve non-model APIs (jobs, endpoints, operations), so only
 * model-call paths count: `:generateContent` / `:streamGenerateContent` (Gemini),
 * `:rawPredict` / `:streamRawPredict` (partner models, e.g. Claude on Vertex) and the
 * OpenAI-compatible `/chat/completions` endpoint. `:countTokens` is free and excluded.
 */
const VERTEX_HOST = /(^|[.-])aiplatform(\.(us|eu)\.rep)?\.googleapis\.com$/i;
const VERTEX_MODEL_CALL = /:(streamGenerateContent|generateContent|streamRawPredict|rawPredict)$|\/chat\/completions$/;

export function isVertexModelCall(url: string): boolean {
  try {
    const u = new URL(url);
    return VERTEX_HOST.test(u.hostname) && VERTEX_MODEL_CALL.test(u.pathname);
  } catch {
    return false;
  }
}

/** Is this request an AI model call the SDK should gate and meter? Exported for tests. */
export function isAIRequestUrl(url: string): boolean {
  return AI_PATTERNS.some((p) => url.includes(p)) || isVertexModelCall(url);
}

/**
 * The real fetch, captured at module load — BEFORE initAtlasBurnAuto patches
 * globalThis.fetch. The SDK uses this for all of its OWN HTTP (gate + ingest) so
 * those calls never re-enter the patched fetch. This is what lets us drop the old
 * shared `isInternalCall` recursion flag, whose single-boolean design let concurrent
 * AI calls skip the gate + cost capture during the gate's await window (SEC-002 #1).
 */
const ORIGINAL_FETCH: typeof fetch | undefined =
  typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function'
    ? globalThis.fetch.bind(globalThis)
    : undefined;

/**
 * Response returned when the gate reports the guardrail is suspended (gate.blocked).
 *
 * Returns a PROVIDER-NATIVE error envelope with HTTP 429, not a one-shape-fits-all
 * 200. Two problems that fixes (SEC-002 #2):
 *   - The old OpenAI-shaped `{choices:[...]}` body threw in Anthropic/Gemini/stream
 *     clients that expect a different shape.
 *   - The old HTTP 200 made an agent loop read "blocked" as a NORMAL answer and keep
 *     going. A 429 makes the provider's own SDK raise its rate-limit error, which
 *     agent frameworks handle by backing off / stopping — and for stream:true the
 *     SDK checks status before reading the stream, so no SSE body is needed.
 *
 * The `x-atlasburn-blocked` header + `_atlasburn` body field positively identify a
 * guardrail block (vs. a real provider 429). Exported for tests.
 */
export function buildBlockedResponse(url: string, gate: { message?: string; reason?: string }): Response {
  const message = gate.message || "Request blocked by AtlasBurn safety guardrails (budget / runaway protection).";
  const reason = gate.reason || "guardrail_suspended";
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Retry-After': '60',
    // Stop the provider SDK's automatic retries (OpenAI/Anthropic honor this). Without
    // it they retry the 429 twice, honoring Retry-After, so a blocked call stalls the
    // host for ~2 minutes before the error surfaces. A block should fail fast.
    'x-should-retry': 'false',
    'x-atlasburn-blocked': '1',
    'x-atlasburn-reason': reason,
  };
  const marker = { blocked: true, reason };

  let body: unknown;
  if (url.includes('api.anthropic.com')) {
    body = { type: 'error', error: { type: 'rate_limit_error', message }, _atlasburn: marker };
  } else if (url.includes('generativelanguage.googleapis.com') || isVertexModelCall(url)) {
    body = { error: { code: 429, message, status: 'RESOURCE_EXHAUSTED' }, _atlasburn: marker };
  } else if (url.includes('cohere')) {
    body = { message, _atlasburn: marker };
  } else if (url.includes('bedrock-runtime')) {
    headers['x-amzn-errortype'] = 'ThrottlingException';
    body = { message, _atlasburn: marker };
  } else {
    // OpenAI + OpenAI-compatible (Azure, OpenRouter, Groq, Together, DeepSeek, xAI, Mistral).
    body = { error: { message, type: 'rate_limit_exceeded', code: 'atlasburn_guardrail', param: null }, _atlasburn: marker };
  }
  return new Response(JSON.stringify(body), { status: 429, headers });
}

/**
 * Rough, dependency-free token estimate (~4 chars/token). Used ONLY as a
 * fallback when a provider streams a response WITHOUT usage data (e.g. OpenAI
 * SSE when `stream_options.include_usage` couldn't be injected). Records derived
 * this way are flagged `estimated:true` and must be treated as approximate —
 * never as exact billing truth. We deliberately avoid a heavyweight BPE
 * tokenizer dependency (Law 1: never crash/burden the host app).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

/** Best-effort extraction of prompt text from a provider request body (for the
 * estimate fallback). Handles Chat Completions (`messages`), Responses (`input`),
 * and legacy Completions (`prompt`). Never throws. */
function extractPromptText(body: any): string {
  try {
    if (Array.isArray(body?.messages)) {
      return body.messages.map((m: any) =>
        typeof m?.content === 'string'
          ? m.content
          : Array.isArray(m?.content)
            ? m.content.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join(' ')
            : ''
      ).join('\n');
    }
    if (typeof body?.input === 'string') return body.input;
    if (typeof body?.prompt === 'string') return body.prompt;
  } catch (e) { /* fail silent */ }
  return '';
}

/**
 * I3 — pure body transform. OpenAI omits token usage from SSE responses unless
 * the request opts in with `stream_options:{include_usage:true}`, so streamed
 * OpenAI calls otherwise log $0 tokens. Given a raw JSON request body, inject
 * the flag when the request streams without it. Returns the (possibly unchanged)
 * body, the extracted prompt text, and whether injection happened. Pure +
 * exported so tests and other transports can reuse it. Fails open.
 */
/**
 * `stream_options.include_usage` belongs to the Chat Completions and legacy
 * Completions APIs ONLY. The Responses API (`/v1/responses`, the OpenAI Agents SDK's
 * default) defines no such option — its `stream_options` accepts only
 * `include_obfuscation` — and already reports usage on the final `response.completed`
 * event. Injecting there alters a request with a parameter OpenAI does not define
 * (Law 2: never risk the host's call), so injection is limited to these paths.
 * Works for OpenAI, Azure OpenAI deployments and the proxy's `/openai/...` routes.
 */
export function supportsStreamUsageOption(urlOrPath: string): boolean {
  let path = urlOrPath || '';
  try { path = new URL(urlOrPath).pathname; } catch { path = path.split('?')[0]; }
  return /\/(chat\/)?completions\/?$/.test(path);
}

export function injectStreamUsage(bodyText: string): { body: string; promptText: string; injected: boolean } {
  try {
    if (!bodyText || bodyText.trimStart()[0] !== '{') return { body: bodyText, promptText: '', injected: false };
    const parsed = JSON.parse(bodyText);
    const promptText = extractPromptText(parsed);
    if (parsed.stream !== true) return { body: bodyText, promptText, injected: false };
    if (parsed.stream_options && parsed.stream_options.include_usage) return { body: bodyText, promptText, injected: false };
    parsed.stream_options = { ...(parsed.stream_options || {}), include_usage: true };
    return { body: JSON.stringify(parsed), promptText, injected: true };
  } catch (e) {
    return { body: bodyText, promptText: '', injected: false };
  }
}

/**
 * I1 — extract prompt/completion token counts across provider response shapes:
 *  - OpenAI-compatible: usage.prompt_tokens / completion_tokens
 *    (OpenAI, Azure, OpenRouter, Mistral, Groq, Together, DeepSeek, xAI)
 *  - Anthropic: usage.input_tokens / output_tokens
 *  - Gemini: usageMetadata.promptTokenCount / candidatesTokenCount
 *  - Cohere: nested under usage|meta . billed_units|tokens . input_tokens/output_tokens
 * (Bedrock reports counts in HTTP headers, handled separately at the response.)
 *
 * Anthropic prompt caching: `input_tokens` counts ONLY the uncached part. Cached
 * context arrives separately as `cache_read_input_tokens` (billed ~0.1x) and
 * `cache_creation_input_tokens` (billed 1.25x, or 2x for 1-hour writes). `prompt`
 * is therefore the TOTAL input (uncached + cache read + cache write) so loop
 * detection sees the real context size; the cache parts are returned separately
 * (only when non-zero) so the server can price them at their own rates.
 * OpenAI and Gemini already include cached tokens in prompt_tokens/promptTokenCount.
 * Anthropic streams put usage on `message_start` under `message.usage`.
 *
 * Gemini thinking: `candidatesTokenCount` EXCLUDES the model's thinking tokens, which
 * come separately as `thoughtsTokenCount` and are billed at the output rate. They are
 * added to `completion` so the cost matches the bill (OpenAI's completion_tokens and
 * Anthropic's output_tokens already include their reasoning/thinking tokens).
 */
export interface TokenUsage {
  prompt: number;
  completion: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  /** Price modifiers reported by the provider (see extractTokenUsage). */
  speed?: string;
  serviceTier?: string;
  geo?: string;
}

export function extractTokenUsage(obj: any): TokenUsage {
  if (!obj || typeof obj !== 'object') return { prompt: 0, completion: 0 };
  // `response.usage`: OpenAI Responses API stream events (`response.completed`,
  // `response.incomplete`) nest the whole response — usage and model included.
  const u = obj.usage || obj.message?.usage || obj.response?.usage || obj.usageMetadata || {};
  const nested = u.billed_units || u.tokens || obj.meta?.billed_units || obj.meta?.tokens || {};
  const num = (v: any) => (typeof v === 'number' && isFinite(v) && v > 0 ? v : 0);
  const tag = (v: any) => (typeof v === 'string' && /^[a-z0-9_-]{1,24}$/.test(v) ? v : undefined);
  // Anthropic: input_tokens is only the UNCACHED part; cache reads/writes come separately.
  const cacheRead = num(u.cache_read_input_tokens);
  const cacheWrite = num(u.cache_creation_input_tokens);
  const cacheWrite1h = Math.min(cacheWrite, num(u.cache_creation?.ephemeral_1h_input_tokens));
  const thoughts = num(u.thoughtsTokenCount); // Gemini thinking, billed as output
  const basePrompt = num(u.prompt_tokens ?? u.input_tokens ?? u.promptTokenCount ?? nested.input_tokens);
  // Other providers report cached input INSIDE their prompt count (no extra charge to
  // add, just a cheaper rate for that part): OpenAI / xAI / OpenRouter Chat
  // `prompt_tokens_details.cached_tokens`, OpenAI Responses `input_tokens_details.cached_tokens`,
  // Gemini `cachedContentTokenCount`, DeepSeek `prompt_cache_hit_tokens`, Moonshot `cached_tokens`.
  // Reported as cacheRead (clamped to the prompt) so the server prices it at the cached rate.
  const includedCached = cacheRead || cacheWrite ? 0 : Math.min(basePrompt, num(
    u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ??
    u.cachedContentTokenCount ?? u.prompt_cache_hit_tokens ?? u.cached_tokens,
  ));
  const out: TokenUsage = {
    prompt: basePrompt + cacheRead + cacheWrite,
    completion: num(u.completion_tokens ?? u.output_tokens ?? u.candidatesTokenCount ?? nested.output_tokens) + thoughts,
  };
  if (cacheRead || includedCached) out.cacheRead = cacheRead || includedCached;
  if (cacheWrite) out.cacheWrite = cacheWrite;
  if (cacheWrite1h) out.cacheWrite1h = cacheWrite1h;
  // Price modifiers the provider reports (short lowercase tags only): Anthropic
  // `usage.speed` ("fast" = 2x), `usage.inference_geo` ("us" = 1.1x), `usage.service_tier`;
  // OpenAI `service_tier` ("flex" / "priority" / "fast") on the response object.
  const speed = tag(u.speed);
  const serviceTier = tag(u.service_tier ?? obj.service_tier ?? obj.response?.service_tier);
  const geo = tag(u.inference_geo);
  if (speed) out.speed = speed;
  if (serviceTier) out.serviceTier = serviceTier;
  if (geo) out.geo = geo;
  return out;
}

/**
 * Merge token usage seen across stream events. Anthropic reports input (and cache)
 * counts on `message_start` and the cumulative output on `message_delta`, so a later
 * event must never wipe an earlier non-zero field: keep the largest value per field.
 * (OpenAI sends one final usage chunk; Gemini repeats cumulative usageMetadata.)
 */
export function mergeTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const out: TokenUsage = {
    prompt: Math.max(a.prompt, b.prompt),
    completion: Math.max(a.completion, b.completion),
  };
  for (const k of ['cacheRead', 'cacheWrite', 'cacheWrite1h'] as const) {
    const v = Math.max(a[k] || 0, b[k] || 0);
    if (v) out[k] = v;
  }
  for (const k of ['speed', 'serviceTier', 'geo'] as const) {
    const v = b[k] || a[k];
    if (v) out[k] = v;
  }
  return out;
}

/** Wire format for the ingest route: the cache fields are sent only when present. */
export function usagePayload(t: TokenUsage): Record<string, number | string> {
  const p: Record<string, number | string> = { prompt_tokens: t.prompt, completion_tokens: t.completion };
  if (t.cacheRead) p.cache_read_input_tokens = t.cacheRead;
  if (t.cacheWrite) p.cache_creation_input_tokens = t.cacheWrite;
  if (t.cacheWrite1h) p.cache_creation_1h_input_tokens = t.cacheWrite1h;
  if (t.speed) p.speed = t.speed;
  if (t.serviceTier) p.service_tier = t.serviceTier;
  if (t.geo) p.inference_geo = t.geo;
  return p;
}

function generateForensicId(): string {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID) {
      return globalThis.crypto.randomUUID();
    }
  } catch (e) { }
  // `evt_` prefix (NOT `abn_`) so event IDs are visually unambiguous next to API keys.
  return `evt_${Date.now()}_${Math.random().toString(36).substring(2, 15)}`;
}

function resolveIngestUrl(options: AtlasBurnSDKOptions): string {
  if (options.ingestUrl) return options.ingestUrl;
  // LOCAL DEFAULT: Point to the current origin's API routes
  if (typeof window !== 'undefined') return `${window.location.origin}/api/ingest`;
  return "https://app.atlasburn.com/api/ingest"; 
}

function resolveGateUrl(options: AtlasBurnSDKOptions): string {
  if (options.gateUrl) return options.gateUrl;
  // LOCAL DEFAULT: Point to the current origin's API routes
  if (typeof window !== 'undefined') return `${window.location.origin}/api/gate`;
  return "https://app.atlasburn.com/api/gate";
}

type GateDecision = { blocked: boolean; status: string; message?: string; reason?: string; failed?: boolean };

/** Decisions older than this are never served from cache; the call waits for a fresh check. */
const GATE_MAX_STALE_MS = 60_000;

class AtlasBurnIngestor {
  private queue: any[] = [];
  private options: AtlasBurnSDKOptions;
  private isProcessing: boolean = false;
  private pendingFlush: Promise<void> | null = null;
  private maxRetries: number = 3;
  private resolvedIngestUrl: string;
  private resolvedGateUrl: string;
  private flushInterval: any;
  private gateCache = new Map<string, { decision: GateDecision; at: number }>();
  private gateInflight = new Map<string, Promise<GateDecision>>();
  private throttleNext = new Map<string, number>();

  constructor(options: AtlasBurnSDKOptions) {
    this.resolvedIngestUrl = resolveIngestUrl(options);
    this.resolvedGateUrl = resolveGateUrl(options);
    this.options = {
      batchSize: 5,
      maxQueueSize: 200, 
      ...options,
      metadata: {
        sdkVersion: SDK_VERSION,
        environment: typeof process !== 'undefined' ? (process.env.NODE_ENV || 'production') : 'browser',
        ...options.metadata
      }
    };

    if (typeof setInterval !== 'undefined') {
      this.flushInterval = setInterval(() => this.flush(), 5000);
      // Never keep the host process alive just for telemetry: scripts, CLIs, cron jobs
      // and serverless handlers must exit normally. Pending events still go out via the
      // 'beforeExit' flush below. (Node returns a Timeout with unref; browsers a number.)
      (this.flushInterval as any)?.unref?.();
    }

    if (typeof process !== 'undefined' && process.on) {
      process.on('beforeExit', () => this.flush());
    }
  }

  /** Report a capture/gate anomaly out-of-band: a `debug` log + the operator
   *  `onError` callback. Never throws into the host (Law 1), never blocks (Law 2) —
   *  it just breaks the silence so a provider format change isn't an invisible $0. */
  public diag(info: AtlasBurnDiagnostic): void {
    if (this.options.debug) {
      try { console.warn(`[AtlasBurn SDK] ${info.stage}`, info.model || '', info.url || '', info.error ?? ''); } catch { /* noop */ }
    }
    if (typeof this.options.onError === 'function') {
      try { this.options.onError(info); } catch { /* a bad callback must never crash the host */ }
    }
  }

  public async checkGate(featureId: string): Promise<GateDecision> {
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.options.apiKey) {
        headers['Authorization'] = `Bearer ${this.options.apiKey.trim()}`;
      }
      const response = await (ORIGINAL_FETCH || fetch)(this.resolvedGateUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ projectId: this.options.projectId || 'default', featureId }),
        signal: AbortSignal.timeout(this.options.gateTimeoutMs ?? 2500)
      });
      if (!response.ok) return { blocked: false, status: 'active', failed: true };
      return await response.json();
    } catch (e) {
      this.diag({ stage: 'gate_error', url: this.resolvedGateUrl, error: e });
      return { blocked: false, status: 'active', failed: true };
    }
  }

  /**
   * Guardrail decision for a feature, without paying a gate round-trip on every AI
   * call. Fresh (< gateCacheMs) → reuse. Stale (< 60s) → reuse and refresh in the
   * background. Missing/too old → wait for a check. Concurrent callers share one
   * in-flight check. A failed check never overwrites a known decision (so a known
   * block isn't lifted by one network blip); with no known decision it fails open.
   */
  public async gateDecision(featureId: string): Promise<GateDecision> {
    const ttl = Math.max(0, this.options.gateCacheMs ?? 10_000);
    const hit = this.gateCache.get(featureId);
    if (ttl > 0 && hit) {
      const age = Date.now() - hit.at;
      if (age < ttl) return hit.decision;
      if (age < Math.max(ttl, GATE_MAX_STALE_MS)) {
        void this.refreshGate(featureId);
        return hit.decision;
      }
    }
    return this.refreshGate(featureId);
  }

  private refreshGate(featureId: string): Promise<GateDecision> {
    let inflight = this.gateInflight.get(featureId);
    if (!inflight) {
      inflight = this.checkGate(featureId)
        .then((d) => {
          if (!d.failed) {
            this.gateCache.set(featureId, { decision: d, at: Date.now() });
            return d;
          }
          const known = this.gateCache.get(featureId);
          return known && Date.now() - known.at < GATE_MAX_STALE_MS ? known.decision : d;
        })
        .finally(() => { this.gateInflight.delete(featureId); });
      this.gateInflight.set(featureId, inflight);
    }
    return inflight;
  }

  /** Forget cached gate decisions (tests, or after changing guardrails locally). */
  public clearGateCache(): void {
    this.gateCache.clear();
    this.throttleNext.clear();
  }

  /**
   * Pace a throttled feature to one call per `throttleSpacingMs` (default 2s, the
   * same delay the edge proxy applies). Each call reserves the next free slot, so
   * concurrent calls queue in order. Returns false — without waiting — when the
   * slot is more than `throttleMaxWaitMs` away (default 10s): a flood that deep is
   * held back with a blocked response instead of stalling the host indefinitely.
   * Only reached when the gate says "throttled", which only Throttle and Kill
   * Switch modes ever do; Alert mode never slows a call.
   */
  public async paceThrottled(featureId: string): Promise<boolean> {
    const spacing = Math.max(0, this.options.throttleSpacingMs ?? 2000);
    const maxWait = Math.max(0, this.options.throttleMaxWaitMs ?? 10_000);
    const now = Date.now();
    const slot = Math.max(now, this.throttleNext.get(featureId) ?? 0);
    const wait = slot - now;
    if (wait > maxWait) return false;
    this.throttleNext.set(featureId, slot + spacing);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    return true;
  }

  public enqueue(event: any) {
    if (this.queue.length >= (this.options.maxQueueSize || 200)) this.queue.shift(); 
    this.queue.push({
      ...this.options.metadata,
      ...event,
      eventId: generateForensicId(),
      timestamp: event.timestamp || new Date().toISOString()
    });
    if (this.queue.length >= (this.options.batchSize || 5)) this.flush();
  }

  /**
   * Flush the queue. Coalesces concurrent callers onto ONE draining promise and
   * resolves only when the queue is fully drained — so a single `await flush()`
   * delivers EVERYTHING queued, including events enqueued while an earlier flush
   * was still in flight. (Previously a burst of enqueues + one `await flush()`
   * delivered only the first batch because of an `isProcessing` early-return.)
   */
  public flush(): Promise<void> {
    if (!this.pendingFlush) {
      this.pendingFlush = this.drain().finally(() => { this.pendingFlush = null; });
    }
    return this.pendingFlush;
  }

  private async drain(): Promise<void> {
    if (this.isProcessing) return;
    this.isProcessing = true;
    // Cap each POST at the ingest route's 100-event limit so a large queue never 413s.
    const batchSize = Math.min(Math.max(1, this.options.batchSize || 5), 100);
    try {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, batchSize);
        try {
          await this.sendWithRetry(batch, 0);
        } catch (err) {
          // Law 4 — never throw into the host. Drop on persistent failure (do NOT
          // requeue: would loop), but surface it out-of-band so it isn't invisible.
          this.diag({ stage: 'flush_failed', error: err });
        }
      }
    } finally {
      this.isProcessing = false;
    }
  }

  private async sendWithRetry(events: any[], attempt: number): Promise<void> {
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.options.authToken) headers['Authorization'] = `Bearer ${this.options.authToken}`;
      const response = await (ORIGINAL_FETCH || fetch)(this.resolvedIngestUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          apiKey: this.options.apiKey.trim(),
          projectId: this.options.projectId || 'default',
          events: events
        }),
      });
      if (!response.ok) {
        // 4xx (bad key, bad payload) won't succeed on retry — except timeouts/rate limits.
        const s = response.status;
        const e: any = new Error(`HTTP ${s}`);
        e.permanent = s >= 400 && s < 500 && s !== 408 && s !== 429;
        throw e;
      }
    } catch (err) {
      if (!(err as any)?.permanent && attempt < this.maxRetries) {
        await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 1000));
        return this.sendWithRetry(events, attempt + 1);
      }
      throw err;
    }
  }
}

let globalIngestor: AtlasBurnIngestor | null = null;

export function getIngestor(options?: AtlasBurnSDKOptions) {
  if (!globalIngestor && options) globalIngestor = new AtlasBurnIngestor(options);
  return globalIngestor;
}

let _atlasBurnPatched = false;

/**
 * Wraps {@link injectStreamUsage} for the live fetch path: reads the outgoing
 * OpenAI request body (whether passed as a `Request` or as `init.body`), injects
 * `stream_options.include_usage` when needed, and returns the rebuilt fetch args
 * plus the prompt text (for the estimate fallback). Fails OPEN — any error
 * returns the original args untouched so the host request is never broken.
 */
async function ensureOpenAIStreamUsage(
  args: Parameters<typeof fetch>
): Promise<{ args: Parameters<typeof fetch>; promptText: string; injected: boolean }> {
  try {
    const [input, init] = args;
    const isRequest = typeof Request !== 'undefined' && input instanceof Request;
    const method = (isRequest ? (input as Request).method : (init?.method || 'GET')).toUpperCase();
    if (method !== 'POST') return { args, promptText: '', injected: false };

    // Read the JSON body WITHOUT consuming the caller's stream.
    let bodyText = '';
    if (isRequest) {
      bodyText = await (input as Request).clone().text();
    } else if (typeof init?.body === 'string') {
      bodyText = init.body;
    } else {
      return { args, promptText: '', injected: false };
    }

    const { body: newBody, promptText, injected } = injectStreamUsage(bodyText);
    if (!injected) return { args, promptText, injected: false };

    if (isRequest) {
      // Base the rebuilt request on the ORIGINAL so signal/credentials/mode/cache
      // are preserved — only the body is overridden. (Rebuilding from r.url alone
      // would drop the AbortSignal, silently breaking host timeouts/cancellation.)
      const rebuilt = new Request(input as Request, { body: newBody });
      return { args: [rebuilt, init] as Parameters<typeof fetch>, promptText, injected: true };
    }
    return { args: [input, { ...(init || {}), body: newBody }] as Parameters<typeof fetch>, promptText, injected: true };
  } catch (e) {
    return { args, promptText: '', injected: false };
  }
}

/** Request header that tags one AI call with a product feature. Stripped by the SDK
 *  before the request reaches the provider. */
export const ATLASBURN_FEATURE_HEADER = "x-atlasburn-feature";

/**
 * Tag a single AI call with the product feature it belongs to, so AtlasBurn can
 * break cost down by feature. Pass as request headers on any fetch-based client:
 *
 *   client.messages.create(params, { headers: atlasburnFeature("support-chat") })   // Anthropic
 *   client.chat.completions.create(params, { headers: atlasburnFeature("search") }) // OpenAI
 *
 * For one feature per process, set `metadata.featureId` in `initAtlasBurnAuto` instead.
 */
export function atlasburnFeature(featureId: string): Record<string, string> {
  return { [ATLASBURN_FEATURE_HEADER]: featureId };
}

/** Normalize a feature name: trimmed, max 100 chars, safe characters only. */
export function sanitizeFeatureId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().slice(0, 100).replace(/[^A-Za-z0-9._:/-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || undefined;
}

/** Request headers that put one AI call in a run and tag it with conditions. Stripped
 *  by the SDK (and the edge proxy) before the request reaches the provider. */
export const ATLASBURN_RUN_HEADER = "x-atlasburn-run";
export const ATLASBURN_TAGS_HEADER = "x-atlasburn-tags";
export const MAX_TAGS = 10;

/** Normalize a run id: trimmed, max 128 chars, safe characters only. */
export function sanitizeRunId(raw: unknown): string | undefined {
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  const cleaned = String(raw).trim().slice(0, 128).replace(/[^A-Za-z0-9._:/-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || undefined;
}

/**
 * Normalize tags: at most MAX_TAGS, keys lower-case [a-z0-9_.-] up to 40 chars, values
 * strings/numbers/booleans as text up to 100 chars without control characters.
 * Identical rules in the edge proxy and ingest (test-run-tags.ts checks parity).
 */
export function sanitizeTags(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_TAGS) break;
    const key = k.trim().toLowerCase();
    if (!/^[a-z0-9_.-]{1,40}$/.test(key)) continue;
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') continue;
    const val = String(v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100);
    if (val) out[key] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Tags as one header value: key=value;key=value (values URL-encoded). */
export function encodeTags(tags: Record<string, string | number | boolean>): string {
  const clean = sanitizeTags(tags) || {};
  return Object.entries(clean).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join(';');
}

export function decodeTags(header: unknown): Record<string, string> | undefined {
  if (typeof header !== 'string' || !header) return undefined;
  const obj: Record<string, string> = {};
  for (const part of header.slice(0, 4000).split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    try { obj[part.slice(0, i)] = decodeURIComponent(part.slice(i + 1)); } catch { /* skip a bad value */ }
  }
  return sanitizeTags(obj);
}

/**
 * Put a single AI call in a run, with optional conditions, so AtlasBurn can show cost
 * per run and compare runs by condition. Combine with atlasburnFeature:
 *
 *   client.messages.create(params, { headers: { ...atlasburnFeature("research"), ...atlasburnRun("run-42", { model: "opus", prompt: "v3" }) } })
 *
 * For one run per process, set `metadata.runId` / `metadata.tags` in `initAtlasBurnAuto`.
 */
export function atlasburnRun(runId: string, tags?: Record<string, string | number | boolean>): Record<string, string> {
  const h: Record<string, string> = {};
  const id = sanitizeRunId(runId);
  if (id) h[ATLASBURN_RUN_HEADER] = id;
  if (tags) { const t = encodeTags(tags); if (t) h[ATLASBURN_TAGS_HEADER] = t; }
  return h;
}

/** Tag a single AI call with conditions (no run), e.g. { condition: "baseline", kind: "overhead" }. */
export function atlasburnTags(tags: Record<string, string | number | boolean>): Record<string, string> {
  const t = encodeTags(tags);
  return t ? { [ATLASBURN_TAGS_HEADER]: t } : {};
}

/**
 * Read and REMOVE the AtlasBurn headers (feature, run, tags) from outgoing fetch args,
 * so the provider never sees them. Handles a `Request` input and `init.headers` as
 * Headers, [k, v][] or a record. Fails OPEN — any error returns the original args.
 */
export function takeAtlasBurnHeaders(args: Parameters<typeof fetch>): { args: Parameters<typeof fetch>; featureId?: string; runId?: string; tags?: Record<string, string> } {
  try {
    const [input, init] = args;
    const isRequest = typeof Request !== 'undefined' && input instanceof Request;
    const names = [ATLASBURN_FEATURE_HEADER, ATLASBURN_RUN_HEADER, ATLASBURN_TAGS_HEADER];
    const found: Record<string, string | null> = {};

    let initHeaders = init?.headers;
    if (initHeaders) {
      const h = new Headers(initHeaders as HeadersInit);
      if (names.some((n) => h.has(n))) {
        for (const n of names) if (h.has(n)) { found[n] = h.get(n); h.delete(n); }
        initHeaders = h;
      }
    }

    let newInput = input;
    if (isRequest && names.some((n) => (input as Request).headers.has(n))) {
      const h = new Headers((input as Request).headers);
      for (const n of names) if (h.has(n)) { found[n] = found[n] ?? h.get(n); h.delete(n); }
      newInput = new Request(input as Request, { headers: h });
    }

    const out = {
      featureId: sanitizeFeatureId(found[ATLASBURN_FEATURE_HEADER]),
      runId: sanitizeRunId(found[ATLASBURN_RUN_HEADER]),
      tags: decodeTags(found[ATLASBURN_TAGS_HEADER]),
    };
    if (newInput === input && initHeaders === init?.headers) return { args, ...out };
    const newInit = init ? { ...init, headers: initHeaders } : undefined;
    return { args: (newInit ? [newInput, newInit] : [newInput]) as Parameters<typeof fetch>, ...out };
  } catch {
    return { args };
  }
}

/**
 * Read and REMOVE the feature header from outgoing fetch args, so the provider never
 * sees it. Handles a `Request` input and `init.headers` as Headers, [k, v][] or a
 * record. Fails OPEN — any error returns the original args untouched.
 */
export function takeFeatureHeader(args: Parameters<typeof fetch>): { args: Parameters<typeof fetch>; featureId?: string } {
  try {
    const [input, init] = args;
    const isRequest = typeof Request !== 'undefined' && input instanceof Request;
    let featureId: string | undefined;

    let initHeaders = init?.headers;
    if (initHeaders) {
      const h = new Headers(initHeaders as HeadersInit);
      if (h.has(ATLASBURN_FEATURE_HEADER)) {
        featureId = sanitizeFeatureId(h.get(ATLASBURN_FEATURE_HEADER));
        h.delete(ATLASBURN_FEATURE_HEADER);
        initHeaders = h;
      }
    }

    let newInput = input;
    if (isRequest && (input as Request).headers.has(ATLASBURN_FEATURE_HEADER)) {
      featureId = featureId ?? sanitizeFeatureId((input as Request).headers.get(ATLASBURN_FEATURE_HEADER));
      const h = new Headers((input as Request).headers);
      h.delete(ATLASBURN_FEATURE_HEADER);
      newInput = new Request(input as Request, { headers: h });
    }

    if (newInput === input && initHeaders === init?.headers) return { args, featureId };
    const newInit = init ? { ...init, headers: initHeaders } : undefined;
    return { args: (newInit ? [newInput, newInit] : [newInput]) as Parameters<typeof fetch>, featureId };
  } catch {
    return { args };
  }
}

export function initAtlasBurnAuto(options: AtlasBurnSDKOptions) {
  const ingestor = getIngestor(options);
  if (!ingestor || typeof globalThis === 'undefined' || !globalThis.fetch) return;
  if (_atlasBurnPatched) return;
  _atlasBurnPatched = true;

  let currentFetch = globalThis.fetch;
  // App-wide default feature (metadata.featureId); a per-call x-atlasburn-feature
  // header overrides it. Neither set → the legacy "auto-detect" labels.
  const defaultFeatureId = sanitizeFeatureId(options.metadata?.featureId);
  // Run + conditions: process defaults (metadata.runId / metadata.tags), overridden per
  // call by the x-atlasburn-run / x-atlasburn-tags headers (per-call tags merge on top).
  const defaultRunId = sanitizeRunId(options.metadata?.runId);
  const defaultTags = sanitizeTags(options.metadata?.tags);
  const wrappedFetch = async (...callArgs: Parameters<typeof fetch>): Promise<Response> => {
    const input = callArgs[0];
    const url = (input instanceof Request ? input.url : input?.toString()) || "";
    const isAIUrl = isAIRequestUrl(url);

    if (!isAIUrl) return currentFetch(...callArgs);

    // Feature / run / tags: read + strip the headers so the provider never sees them.
    const tagged = takeAtlasBurnHeaders(callArgs);
    const args = tagged.args;
    const featureId = tagged.featureId || defaultFeatureId;
    const runId = tagged.runId || defaultRunId;
    const tags = tagged.tags || defaultTags ? sanitizeTags({ ...(defaultTags || {}), ...(tagged.tags || {}) }) : undefined;
    // Spread into every captured event; explicit undefined keeps metadata defaults out.
    const callCtx = { runId, tags };

    // Gate check. The ingestor's own HTTP uses ORIGINAL_FETCH, so checkGate never
    // re-enters this wrapper — no recursion flag is needed, and concurrent AI calls
    // are each gated + captured independently (fixes the shared-flag skip, SEC-002 #1).
    if (isAIUrl) {
      try {
        const gate = await ingestor.gateDecision(featureId || "auto-detect");
        if (gate.blocked) {
          // Provider-native 429 (SEC-002 #2) — not a one-shape 200 that breaks
          // non-OpenAI parsers and lets agent loops treat a block as a real answer.
          return buildBlockedResponse(url, gate);
        }
        // Throttled (Throttle / Kill Switch modes only): slow this feature down
        // instead of cutting it. A queue too deep to wait out is held back.
        if (gate.status === "throttled" && !(await ingestor.paceThrottled(featureId || "auto-detect"))) {
          return buildBlockedResponse(url, {
            message: "Request held back by AtlasBurn throttling: this feature is calling faster than its throttle allows. It speeds back up on its own, or resume it in the AtlasBurn dashboard.",
            reason: "guardrail_throttled",
          });
        }
      } catch (e) {
        // Gate check failed — fail open (proceed with the call), per Law 2.
      }
    }

    // I3 — for OpenAI streaming calls, inject stream_options.include_usage into
    // the OUTGOING body so the SSE stream reports real tokens (otherwise $0).
    // promptText is retained for the estimate fallback if usage is still absent.
    let fetchArgs = args;
    let promptText = "";
    let usageInjected = false;
    // Inject include_usage only for the canonical OpenAI API surface (OpenAI +
    // Azure OpenAI), which is guaranteed to support stream_options. Other
    // OpenAI-compatible providers rely on emitted usage or the estimate fallback —
    // we never risk breaking their request by injecting an unsupported field.
    // Chat Completions / Completions only — never the Responses API (see
    // supportsStreamUsageOption), which reports usage on its own.
    if ((url.includes("api.openai.com") || url.includes("openai.azure.com")) && supportsStreamUsageOption(url)) {
      const ensured = await ensureOpenAIStreamUsage(args);
      fetchArgs = ensured.args;
      promptText = ensured.promptText;
      usageInjected = ensured.injected;
    }

    const startTime = Date.now();
    const response = await currentFetch(...fetchArgs);
    const latency = Date.now() - startTime;
    const contentType = response.headers.get("content-type") || "";

    if (contentType.includes("application/json")) {
      try {
        const raw = await response.clone().json();
        // Vertex AI's non-SSE :streamGenerateContent returns a JSON ARRAY of chunks;
        // the token counts ride on the last chunk that carries usage.
        const data = Array.isArray(raw)
          ? [...raw].reverse().find((x) => x && (x.usageMetadata || x.usage)) ?? raw[raw.length - 1] ?? {}
          : raw;
        let tokens = extractTokenUsage(data);
        // Bedrock reports token counts in response HEADERS, not the body.
        if (tokens.prompt === 0 && tokens.completion === 0) {
          tokens = {
            prompt: Number(response.headers.get("x-amzn-bedrock-input-token-count")) || 0,
            completion: Number(response.headers.get("x-amzn-bedrock-output-token-count")) || 0,
          };
        }
        if (tokens.prompt > 0 || tokens.completion > 0) {
          ingestor.enqueue({
            ...callCtx,
            model: data.model || data.modelVersion || "detected-model",
            featureId: featureId || "auto-detect",
            latency,
            usage: usagePayload(tokens)
          });
        } else {
          // 200 JSON from an AI endpoint but no usage extracted — the classic signal
          // of a provider changing its usage format. Surface it instead of $0. (SEC-002 #3)
          ingestor.diag({ stage: 'zero_usage', url, model: data?.model || data?.modelVersion });
        }
      } catch (e) { ingestor.diag({ stage: 'capture_json_failed', url, error: e }); }
    } else if (contentType.includes("text/event-stream")) {
      const reader = response.clone().body?.getReader();
      if (reader) {
        (async () => {
          try {
            const decoder = new TextDecoder();
            let buffer = "", finalModel = "streaming-model";
            let finalTokens: TokenUsage = { prompt: 0, completion: 0 };
            let completionText = "";
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop() || "";
              for (const line of lines) {
                if (!line.startsWith("data: ")) continue;
                const dataStr = line.substring(6).trim();
                if (dataStr === "[DONE]") continue;
                try {
                  const json = JSON.parse(dataStr);
                  if (json.model) finalModel = json.model;
                  if (json.message?.model) finalModel = json.message.model; // Anthropic message_start
                  if (json.response?.model) finalModel = json.response.model; // OpenAI Responses API events
                  if (json.modelVersion) finalModel = json.modelVersion;
                  finalTokens = mergeTokenUsage(finalTokens, extractTokenUsage(json));
                  // Accumulate streamed content for the estimate fallback (chat delta,
                  // legacy text completion, or Gemini parts) — but ONLY when we did
                  // NOT inject include_usage. When injected, OpenAI sends a final
                  // usage chunk, so the fallback never fires and buffering the whole
                  // completion would be wasted heap on every stream.
                  if (!usageInjected) {
                    const delta = json.choices?.[0]?.delta?.content
                      ?? json.choices?.[0]?.text
                      ?? json.candidates?.[0]?.content?.parts?.[0]?.text;
                    if (typeof delta === 'string') completionText += delta;
                  }
                } catch (e) { }
              }
            }
            if (finalTokens.prompt > 0 || finalTokens.completion > 0) {
              ingestor.enqueue({
                ...callCtx,
                model: finalModel,
                featureId: featureId || "auto-detect-stream",
                latency,
                usage: usagePayload(finalTokens)
              });
            } else if (completionText.length > 0 || promptText.length > 0) {
              // I3 fallback — the provider streamed no usage (injection couldn't be
              // applied, or the provider never emits it). Estimate from text and
              // flag the record estimated:true so it's disclosed, never billed as exact.
              ingestor.enqueue({
                ...callCtx,
                model: finalModel,
                featureId: featureId || "auto-detect-stream",
                latency,
                estimated: true,
                usage: {
                  prompt_tokens: estimateTokens(promptText),
                  completion_tokens: estimateTokens(completionText),
                },
              });
            } else {
              // Stream ended with no usage AND no text to estimate from — a format
              // change or a provider we can't read. Surface instead of $0. (SEC-002 #3)
              ingestor.diag({ stage: 'zero_usage_stream', url, model: finalModel });
            }
          } catch (e) { ingestor.diag({ stage: 'capture_stream_failed', url, error: e }); }
        })();
      }
    }
    return response;
  };

  // THE KEY FIX: Object.defineProperty instead of direct assignment
  Object.defineProperty(globalThis, 'fetch', {
    get() { return wrappedFetch; },
    set(newFetch) { currentFetch = newFetch; },
    configurable: true,
    enumerable: true,
  });
}

export async function verifyAtlasBurn(options: AtlasBurnSDKOptions) {
  const ingestor = getIngestor(options);
  if (!ingestor) return;
  // apiCallType:'verification' → the ingest route bills a nominal $0.00001 and
  // stores it as a `verification` event, so it's clearly distinguishable from
  // production telemetry in the dashboard (used by `abn test`).
  ingestor.enqueue({ model: "verification-pulse", featureId: "sdk-verification", apiCallType: "verification", usage: { prompt_tokens: 1, completion_tokens: 0 } });
  await ingestor.flush();
}
