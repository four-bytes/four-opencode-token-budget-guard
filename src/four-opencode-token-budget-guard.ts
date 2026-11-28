import type { Plugin } from "@opencode-ai/plugin";
import { envInt, loadConfig } from "./config.js";
import { effectiveLimits, resolveModelContextLimit } from "./model-context.js";
import { writeDiaryEntry } from "./diary.js";
import { estimateTokens } from "./tokens.js";
import { withTimeout } from "./compaction-trigger.js";
import { TokenBudgetExceededError } from "./errors.js";
import { logDebugEvent } from "./debug-logger.js";
import { createThrottle } from "@four-bytes/opencode-plugin-lib";
import {
  runPolicyLoop,
  loadPolicyConfig,
  type Policy,
  type PolicyContext,
} from "./policy-engine.js";
import { MaxStartTokensPolicy } from "./policies/max-start-tokens.js";
import { createTokenMeterTool } from "./token-meter.js";
import { BusPublisher } from "./bus-publisher.js";
import {
  AgentBudgetResolver,
  evaluatePerTurnThreshold,
  loadBudgetConfig,
  loadGrowthParams,
} from "./agent-config.js";
import { TurnTracker } from "./turn-tracker.js";
import { computeGrowthAlarm, formatSlope } from "./growth.js";
import {
  MetricsTracker,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_SESSION_TTL_MS,
  budgetBasis,
  type UsageTokens,
} from "./metrics.js";

// ── Plugin Bus (P4d) ────────────────────────────────────
const busPublisher = new BusPublisher();
// init() is called inside the Plugin callback once ctx.client is available

// Per-session turn state (agent name, per-turn accumulator, turn history)
const turnTracker = new TurnTracker();

// Distinct token metrics per session (context estimate, generated estimate,
// authoritative cumulative usage and cache metrics). Bounded via env, defaults
// are 1000 sessions / 7 days idle TTL.
const metrics = new MetricsTracker(
  envInt("FOUR_TBG_MAX_SESSIONS", DEFAULT_MAX_SESSIONS),
  envInt("FOUR_TBG_SESSION_TTL_MS", DEFAULT_SESSION_TTL_MS),
);

// Track current session ID (set on first event)
let currentSessionID = "";

// Resolved model context windows, keyed by `providerID/modelID` (`null` when
// the provider/model is unknown or the lookup failed).
const modelContextCache = new Map<string, number | null>();

// Last native-compaction *attempt* per session (epoch ms). Starts the cooldown
// so a broken summarize cannot retry-storm. The actual in-flight guard is
// `compactionInFlight`, kept until the summarize call settles.
const lastCompactionTs = new Map<string, number>();

// Session → is-child flag. `parentID` never changes for a session, so the
// lookup is cached per session.
const childSessionCache = new Map<string, boolean>();

/**
 * Deferred native compaction (#102).
 *
 * `chat.message` runs while opencode is starting the request for the same
 * session. Calling `session.summarize()` from there races the prompt loop
 * (`error=Aborted`), so a request only *schedules* compaction here; the
 * summarize itself starts from a `session.idle` transition instead.
 */
interface PendingCompaction {
  providerID: string;
  modelID: string;
}
const pendingCompaction = new Map<string, PendingCompaction>();

/** Sessions with a `session.summarize()` actually running. */
const compactionInFlight = new Set<string>();

/** Last *failed* compaction attempt per session (epoch ms). */
const failedCompactionTs = new Map<string, number>();

/** Last model seen for a session, so a later request without `model` can compact. */
const lastKnownModel = new Map<string, PendingCompaction>();
/** Bound the model cache like the metrics store so long-lived processes stay flat. */
const MAX_KNOWN_MODELS = envInt("FOUR_TBG_MAX_SESSIONS", DEFAULT_MAX_SESSIONS);

/** Remember a session's model with insertion-order eviction once the cap is hit. */
function rememberModel(sessionID: string, model: PendingCompaction): void {
  lastKnownModel.delete(sessionID);
  lastKnownModel.set(sessionID, model);
  while (lastKnownModel.size > MAX_KNOWN_MODELS) {
    const oldest = lastKnownModel.keys().next().value;
    if (oldest === undefined) break;
    lastKnownModel.delete(oldest);
  }
}

/** A request that was blocked and should be reposted after compaction. */
interface BlockedMessage {
  texts: string[];
  agent?: string;
  model?: { providerID: string; modelID: string };
}
const blockedMessages = new Map<string, BlockedMessage>();

/** Sessions where compaction finished and a blocked message must be reposted. */
const resendOnIdle = new Set<string>();

/** Number of automatic reposts per session (bounded to avoid loops). */
const resendCounts = new Map<string, number>();

/** Hard cap on automatic reposts of one blocked message path (per session). */
const MAX_RESENDS = 2;

/** Minimum interval between soft/hard warnings for the same key. */
const WARN_INTERVAL_MS = 60_000;
/** Minimum interval between ordinary (turn-boundary) diary writes. */
const DIARY_MIN_INTERVAL_MS = 30_000;
/** Minimum budget-basis change before writing another ordinary diary entry. */
const DIARY_MIN_TOKEN_DELTA = 5_000;

export const FourTokenBudgetGuardPlugin: Plugin = async (ctx) => {
  const config = loadConfig();
  // Initialize bus publisher with app.log for warning messages
  await busPublisher.init({
    onWarn: (msg, ...args) => {
      ctx.client.app.log({
        body: {
          service: "tbg",
          level: "warn",
          message: msg,
          extra: { details: args.map(a => {
            if (typeof a !== 'object' || a === null) return String(a);
            try {
              return JSON.stringify(a);
            } catch {
              return "[unserializable]";
            }
          }).join(" ") }
        }
      }).catch(() => {});
    }
  });
  logDebugEvent("plugin.loaded", { directory: ctx.directory });
  const directory = (ctx as { directory?: string }).directory;
  const budgetConfig = loadBudgetConfig(directory);
  const agentBudgets = new AgentBudgetResolver(budgetConfig.agents, (agent) => {
    logDebugEvent("config.unknown_agent", { agent });
  });
  const growthParams = loadGrowthParams(budgetConfig.growth);
  const policyConfig = loadPolicyConfig();
  const policies: Policy[] = [new MaxStartTokensPolicy()];

  // ── Debounce state ─────────────────────────────────────
  // Warnings: per session+level (60 s).
  const warnThrottle = createThrottle();
  // Diary: per session, throttled by time AND budget-basis change.
  const diaryState = new Map<string, { ts: number; tokens: number }>();

  function shouldWarn(key: string, intervalMs = WARN_INTERVAL_MS): boolean {
    return warnThrottle.allow(key, { intervalMs });
  }

  function safeToast(body: {
    title: string;
    message: string;
    variant: "info" | "warning" | "error";
    duration?: number;
  }): void {
    try {
      // showToast returns a promise and may reject asynchronously; surface that
      // in the debug log instead of swallowing it, so a broken toast is visible.
      void Promise.resolve(
        ctx.client.tui.showToast({ body: { ...body, duration: body.duration ?? 7000 } }),
      ).catch((e) => {
        logDebugEvent("toast.failed", { error: String(e) });
      });
    } catch (e) {
      // Never let a UI failure break measurement or enforcement, but log it.
      logDebugEvent("toast.failed", { error: String(e) });
    }
  }

  async function maybeWriteDiary(
    reason: "turn" | "limit_exceeded" | "policy_enforce",
    sessionID: string,
    msgRole: string,
    /** Budget basis including the incoming request, computed by the caller. */
    basis: number,
    force = false,
  ): Promise<void> {
    const m = metrics.get(sessionID);
    const now = Date.now();
    const last = diaryState.get(sessionID);

    if (
      !force &&
      last &&
      now - last.ts < DIARY_MIN_INTERVAL_MS &&
      Math.abs(basis - last.tokens) < DIARY_MIN_TOKEN_DELTA
    ) {
      return;
    }
    diaryState.set(sessionID, { ts: now, tokens: basis });

    try {
      await writeDiaryEntry(config.diaryDir, {
        ts: new Date().toISOString(),
        sessionID,
        msgRole,
        tokensApprox: basis,
        cumulative: basis,
        softLimit: config.softLimit,
        hardLimit: config.hardLimit,
        reason,
        contextEstimate: m.contextEstimate,
        generatedEstimate: m.generatedEstimate,
        cumulativeUsage: m.cumulativeUsage,
        cacheRead: m.cacheRead,
        cacheWrite: m.cacheWrite,
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[four-tbg] diary write failed (${reason}):`, err);
    }
  }

  /** Per-turn threshold: soft/hard warn (never throw) against the agent budget. */
  function checkPerTurnThreshold(sessionID: string, turnTokens: number): void {
    const agent = turnTracker.getAgent(sessionID) ?? "unknown";
    const budget = agentBudgets.resolve(agent);
    const level = evaluatePerTurnThreshold(turnTokens, budget);
    if (!level) return;

    const key = `${sessionID}:per-turn:${level}`;
    if (!shouldWarn(key)) return;

    const limit = level === "hard" ? budget.hardPerTurn : budget.softPerTurn;
    const turnNumber = turnTracker.getTurnNumber(sessionID);
    const message = `[${agent}] turn ${turnNumber}: ${turnTokens} tokens exceed ${level === "hard" ? "hardPerTurn" : "softPerTurn"} ${limit}`;
    logDebugEvent("per_turn.limit_exceeded", {
      level,
      agent,
      sessionID,
      turnNumber,
      turnTokens,
      limit,
    });
    safeToast({
      title: "Per-Turn Budget ⚠️",
      message,
      variant: level === "hard" ? "error" : "warning",
    });
  }

  /** Context-growth slope alarm (soft/hard), evaluated at turn boundaries. */
  function checkSlopeAlarm(sessionID: string, agent: string | null): void {
    const history = turnTracker.getHistory(sessionID);
    const alarm = computeGrowthAlarm(history, growthParams);
    const agentLabel = agent ?? "unknown";

    if (alarm.hard) {
      const key = `${sessionID}:slope:hard`;
      if (shouldWarn(key)) {
        const message = `context growing ${formatSlope(alarm.hard.slope)}`;
        logDebugEvent("growth.hard_alarm", {
          agent: agentLabel,
          sessionID,
          slope: alarm.hard.slope,
          projected: alarm.hard.projected,
        });
        safeToast({ title: "Context Growth ⚠️", message, variant: "error" });
      }
      return;
    }

    if (alarm.soft) {
      const key = `${sessionID}:slope:soft`;
      if (shouldWarn(key)) {
        const message = `context growing ${formatSlope(alarm.soft.slope)}`;
        logDebugEvent("growth.soft_alarm", {
          agent: agentLabel,
          sessionID,
          slope: alarm.soft.slope,
          growthPctObserved: alarm.soft.growthPctObserved,
        });
        safeToast({ title: "Context Growth ⚠️", message, variant: "warning" });
      }
    }
  }

  /**
   * Adopt a newly seen session for the token meter. A new session (no metrics
   * yet) wins; a session whose tokens we already track does not steal focus
   * (compaction can create a new ID while the metrics belong to the old one).
   */
  function trackSession(sessionID: string): void {
    if (!sessionID || sessionID === currentSessionID) return;
    // An empty currentSessionID is uninitialized, not "no focus": adopt the
    // first session even when its first event already contains tokens.
    if (currentSessionID === "") {
      currentSessionID = sessionID;
      return;
    }
    const m = metrics.get(sessionID);
    const untouched =
      m.contextEstimate === 0 &&
      m.contextUsage === 0 &&
      m.cumulativeUsage === 0;
    if (untouched) currentSessionID = sessionID;
  }

  /**
   * Drop all tracked token/turn state for a session (after compaction) so stale
   * usage cannot keep firing the budget gate or skew the slope alarm. Also drops
   * the current-session focus so it is re-adopted on the next event.
   */
  function resetSessionState(sessionID: string): void {
    metrics.reset(sessionID);
    turnTracker.reset(sessionID);
    if (currentSessionID === sessionID) currentSessionID = "";
  }

  /** Context window of the model handling the request, cached per model. */
  async function resolveModelContext(
    providerID: string,
    modelID: string,
  ): Promise<number | null> {
    const key = `${providerID}/${modelID}`;
    if (modelContextCache.has(key)) return modelContextCache.get(key)!;
    try {
      const res = await ctx.client.config.providers();
      const providers = res.data?.providers ?? [];
      const ctxLimit = resolveModelContextLimit(providers, providerID, modelID);
      modelContextCache.set(key, ctxLimit);
      return ctxLimit;
    } catch (err) {
      logDebugEvent("model_context.lookup_failed", {
        providerID,
        modelID,
        error: String(err),
      });
      modelContextCache.set(key, null);
      return null;
    }
  }

  /**
   * True for child/subagent sessions (non-empty `parentID`). Native summarize
   * kills a child session, so compaction may only run for a root session.
   * Unresolvable sessions fall back to root behaviour and are not cached.
   */
  async function isChildSession(sessionID: string): Promise<boolean> {
    if (!sessionID || sessionID === "unknown" || sessionID === "default") {
      return false;
    }
    const cached = childSessionCache.get(sessionID);
    if (cached !== undefined) return cached;
    try {
      const res = await ctx.client.session.get({
        path: { id: sessionID },
        query: { directory: process.cwd() },
        throwOnError: true,
      });
      const parentID = (res as { data?: { parentID?: string | null } }).data
        ?.parentID;
      const isChild = typeof parentID === "string" && parentID.length > 0;
      childSessionCache.set(sessionID, isChild);
      return isChild;
    } catch (err) {
      // Unknown target → preserve root behaviour rather than block. Not cached,
      // so a later lookup can still succeed.
      logDebugEvent("compaction.parent_lookup_error", {
        sessionID,
        error: String(err),
      });
      return false;
    }
  }

  /** True while opencode reports the session as busy or retrying. */
  async function isSessionBusy(sessionID: string): Promise<boolean> {
    try {
      const res = await ctx.client.session.status({
        query: { directory: process.cwd() },
      });
      const status = (res as { data?: Record<string, { type?: string }> }).data?.[
        sessionID
      ];
      return !!status && status.type !== "idle";
    } catch (err) {
      // Status is only a safety net; the triggering idle event is the primary
      // signal, so a failed lookup must not block compaction forever.
      logDebugEvent("compaction.status_error", {
        sessionID,
        error: String(err),
      });
      return false;
    }
  }

  /**
   * Remember that this session should be compacted once it goes idle (#102).
   * Deliberately does NOT call summarize: `chat.message` runs while the request
   * is starting, and summarizing there races the prompt loop.
   */
  function scheduleCompaction(
    sessionID: string,
    model: { providerID: string; modelID: string },
    basis: number,
  ): void {
    pendingCompaction.set(sessionID, model);
    logDebugEvent("compaction.deferred", {
      sessionID,
      providerID: model.providerID,
      modelID: model.modelID,
      budgetBasis: basis,
    });
  }

  /**
   * Run opencode's native session compaction (same as /compact) for a session
   * whose request previously scheduled it. Only called from an idle transition,
   * so summarize never runs concurrently with the session's prompt loop.
   */
  async function startPendingCompaction(sessionID: string): Promise<void> {
    const pending = pendingCompaction.get(sessionID);
    if (!pending) return;
    if (compactionInFlight.has(sessionID)) return;

    // Claim the session SYNCHRONOUSLY, before any await: two idle events can
    // interleave while `isChildSession`/`isSessionBusy` are pending, and must
    // not both start a summarize. `handedOff` marks that the summarize call
    // itself now owns the flag (it clears it when that call settles).
    compactionInFlight.add(sessionID);
    pendingCompaction.delete(sessionID);
    let handedOff = false;

    try {
      if (await isChildSession(sessionID)) {
        logDebugEvent("compaction.skipped_child", { sessionID });
        return;
      }

      // A queued follow-up prompt may already own the session again. Put the
      // request back and retry on the next idle transition instead of racing.
      if (await isSessionBusy(sessionID)) {
        pendingCompaction.set(sessionID, pending);
        logDebugEvent("compaction.deferred_busy", { sessionID });
        return;
      }

      lastCompactionTs.set(sessionID, Date.now());
      logDebugEvent("compaction.triggered", {
        sessionID,
        providerID: pending.providerID,
        modelID: pending.modelID,
      });
      // `auto: true` makes opencode append the synthetic "continue" turn after
      // the summary, so the session resumes the last task instead of stopping.
      // The v1 SDK types omit `auto` (the route accepts it), so it is passed as
      // a plain object rather than an inline literal to avoid excess-property
      // checking.
      const body = {
        providerID: pending.providerID,
        modelID: pending.modelID,
        auto: true,
      };
      const call = ctx.client.session.summarize({
        path: { id: sessionID },
        query: { directory: process.cwd() },
        body,
        throwOnError: true,
      });
      handedOff = true;
      // Keep the in-flight flag until the underlying call really settles:
      // `withTimeout` only stops waiting, and a second summarize must never
      // overlap a still-running one.
      void Promise.resolve(call)
        .then(
          () => {},
          () => {},
        )
        .finally(() => {
          compactionInFlight.delete(sessionID);
        });
      await withTimeout(call, config.compactTimeoutMs, "native session.summarize()");
      failedCompactionTs.delete(sessionID);
      logDebugEvent("compaction.succeeded", { sessionID });
    } catch (err) {
      failedCompactionTs.set(sessionID, Date.now());
      logDebugEvent("compaction.error", { sessionID, error: String(err) });
    } finally {
      if (!handedOff) compactionInFlight.delete(sessionID);
    }
  }

  /**
   * Repost a request that was blocked while no compaction could run. Called
   * from an idle transition after compaction has finished, so the user does not
   * have to retype the message.
   */
  async function resendBlockedMessage(sessionID: string): Promise<void> {
    const msg = blockedMessages.get(sessionID);
    blockedMessages.delete(sessionID);
    if (!msg) return;
    if (msg.texts.length === 0) {
      // No text part to repost (e.g. an attachment-only prompt).
      logDebugEvent("compaction.resend_skipped_empty", { sessionID });
      return;
    }

    const attempt = (resendCounts.get(sessionID) ?? 0) + 1;
    resendCounts.set(sessionID, attempt);
    try {
      logDebugEvent("compaction.resend", {
        sessionID,
        attempt,
        parts: msg.texts.length,
      });
      await ctx.client.session.promptAsync({
        path: { id: sessionID },
        query: { directory: process.cwd() },
        body: {
          ...(msg.model ? { model: msg.model } : {}),
          ...(msg.agent ? { agent: msg.agent } : {}),
          parts: msg.texts.map((text) => ({ type: "text" as const, text })),
        },
        throwOnError: true,
      });
      safeToast({
        title: "Token Budget — Message Resent",
        message:
          "Compaction finished; the blocked message was resent automatically.",
        variant: "info",
      });
    } catch (err) {
      logDebugEvent("compaction.resend_error", {
        sessionID,
        error: String(err),
      });
    }
  }

  /** Idle transition: repost a blocked message first, otherwise compact. */
  async function flushIdle(sessionID: string): Promise<void> {
    if (!sessionID) return;
    if (resendOnIdle.has(sessionID)) {
      resendOnIdle.delete(sessionID);
      await resendBlockedMessage(sessionID);
      return;
    }
    await startPendingCompaction(sessionID);
  }

  if (!config.enabled) {
    return {};
  }

  return {
    // ── Pre-request enforcement ─────────────────────────────────────────────
    // `chat.message` is awaited by opencode before the request is sent, so a
    // thrown TokenBudgetExceededError actually blocks the request. The `event`
    // hook is fire-and-forget at the opencode level and must never be relied on
    // for enforcement.
    "chat.message": async (input, output) => {
      const sessionID = input.sessionID;
      const agent =
        input.agent && input.agent.trim().length > 0 ? input.agent : null;

      try {
        // Measure the request that is about to be sent as well: the incoming
        // user parts are not in the event history yet, so include them in the
        // basis (they are not persisted here — later events replace them by id).
        const incoming = (output?.parts ?? []).reduce(
          (sum, part) => sum + (part.type === "text" ? estimateTokens(part.text) : 0),
          0,
        );
        const basis = budgetBasis(metrics.get(sessionID)) + incoming;

        // Resolve the model once and use it for BOTH compaction and model-aware
        // limits. A request may omit `model`; using the raw input for limits
        // would then silently bypass the model-aware hard limit.
        const promptModel =
          input.model?.providerID && input.model?.modelID
            ? {
                providerID: input.model.providerID,
                modelID: input.model.modelID,
              }
            : lastKnownModel.get(sessionID);
        if (input.model?.providerID && input.model?.modelID) {
          // Remember which model handles this session: a later request may omit
          // `model`, but a deferred compaction still needs one.
          rememberModel(sessionID, {
            providerID: input.model.providerID,
            modelID: input.model.modelID,
          });
        }
        const modelContext = promptModel
          ? await resolveModelContext(promptModel.providerID, promptModel.modelID)
          : null;
        const limits = effectiveLimits(
          config.softLimit,
          config.hardLimit,
          config.modelMarginPct,
          modelContext,
        );

        // Native compaction starts at `compactPct` of the effective hard limit,
        // deliberately INCLUDING the over-hard-limit range (#102): once the
        // budget is exhausted, compaction is the only way back. It is scheduled
        // here and started from an idle transition, never from this hook.
        const compactThreshold = Math.floor(
          (limits.hardLimit * config.compactPct) / 100,
        );
        const wantsCompaction = basis >= compactThreshold;

        // Session healthy again: drop stale block/resend bookkeeping.
        if (!wantsCompaction) {
          blockedMessages.delete(sessionID);
          resendOnIdle.delete(sessionID);
          resendCounts.delete(sessionID);
        }

        const lastAttemptTs =
          Math.max(
            lastCompactionTs.get(sessionID) ?? 0,
            failedCompactionTs.get(sessionID) ?? 0,
          ) || undefined;
        const cooldownActive =
          lastAttemptTs !== undefined &&
          Date.now() - lastAttemptTs < config.compactCooldownMs;
        const failedTs = failedCompactionTs.get(sessionID);
        const lastTs = lastCompactionTs.get(sessionID);
        const lastOutcomeFailed =
          failedTs !== undefined && (lastTs === undefined || failedTs >= lastTs);
        const failedWithinCooldown = lastOutcomeFailed && cooldownActive;
        const inFlight = compactionInFlight.has(sessionID);
        const child = wantsCompaction ? await isChildSession(sessionID) : false;

        // Blocking is only justified when nothing can clear the context soon:
        // a child session, a summarize already running, or an active cooldown
        // (a failed attempt, or a recent success that still left us above the
        // hard limit). Otherwise the request passes and compaction runs as soon
        // as the session is idle.
        const canCompact =
          !!promptModel && !child && !inFlight && !cooldownActive;

        // "scheduled" is the subset that actually triggers a summarize; a
        // successful summary inside the cooldown must not be repeated (that is
        // what the cooldown is for). The toast below distinguishes the two.
        const scheduled = wantsCompaction && canCompact;
        if (scheduled) {
          scheduleCompaction(sessionID, promptModel!, basis);
        }

        if (basis >= limits.softLimit) {
          const isHard = basis >= limits.hardLimit;
          const level = isHard ? "HARD" : "SOFT";
          const clampedByModel =
            modelContext !== null && limits.hardLimit < config.hardLimit;

          if (shouldWarn(`${sessionID}:limit:${level}`)) {
            // Toast is scheduled before any await so the hard-limit throw can
            // never skip it. HARD is visually distinct and stays up longer.
            const blockReason = !promptModel
              ? "no model available for compaction"
              : child
                ? "child sessions cannot be compacted"
                : inFlight
                  ? "a compaction is already running"
                  : failedWithinCooldown
                    ? "the last compaction failed"
                    : null;
            safeToast({
              title: isHard
                ? "Token Budget — Hard Limit ⛔"
                : "Token Budget — Soft Limit ⚠️",
              message: isHard
                ? blockReason
                  ? `Token budget guard blocked the request: ${basis} tokens exceed the hard limit of ${limits.hardLimit} (${blockReason}). Run /compact or start a new session to continue.`
                  : scheduled
                    ? `Token budget guard: ${basis} tokens exceed the hard limit of ${limits.hardLimit}${clampedByModel ? ` (model-aware, context ${modelContext})` : ""}. Compaction runs automatically when this turn finishes — or run /compact / start a new session now.`
                    : `Token budget guard: ${basis} tokens exceed the hard limit of ${limits.hardLimit}. A compaction ran recently without getting back under the limit — run /compact or start a new session to continue.`
                : `Approaching the hard limit: ${basis} tokens (soft=${limits.softLimit}, hard=${limits.hardLimit}).`,
              variant: isHard ? "error" : "warning",
              duration: isHard ? 12000 : undefined,
            });
          }

          logDebugEvent("limit.exceeded", {
            limitType: isHard ? "hard" : "soft",
            sessionID,
            budgetBasis: basis,
            softLimit: limits.softLimit,
            hardLimit: limits.hardLimit,
            action: isHard
              ? canCompact
                ? "defer_compaction"
                : "throw"
              : "return",
          });

          await maybeWriteDiary(
            "limit_exceeded",
            sessionID,
            "pre-request",
            basis,
            isHard,
          );

          if (isHard && !canCompact) {
            // Remember the blocked text so it can be reposted after a later
            // successful compaction — only when compaction is actually possible.
            if (promptModel && !child) {
              const texts: string[] = [];
              for (const part of output?.parts ?? []) {
                if (part.type === "text") texts.push(part.text);
              }
              if (
                texts.length > 0 &&
                (resendCounts.get(sessionID) ?? 0) < MAX_RESENDS
              ) {
                blockedMessages.set(sessionID, {
                  texts,
                  ...(agent ? { agent } : {}),
                  model: promptModel,
                });
                logDebugEvent("compaction.blocked_message_saved", {
                  sessionID,
                  parts: texts.length,
                });
              }
            }
            throw new TokenBudgetExceededError(
              sessionID,
              basis,
              limits.hardLimit,
            );
          }
        }

        // Policy-Loop (pre-request, so `enforce` actually blocks).
        const pCtx: PolicyContext = { sessionID, cumulative: basis };
        const policyResults = await runPolicyLoop(policies, pCtx, policyConfig);

        for (const result of policyResults) {
          if (result.level === "enforce") {
            await maybeWriteDiary("policy_enforce", sessionID, "pre-request", basis, true);
            const policyLimit = result.limit ?? limits.hardLimit;
            logDebugEvent("policy.enforce", {
              policyName: result.name,
              message: result.message,
              sessionID,
              budgetBasis: basis,
              softLimit: config.softLimit,
              hardLimit: policyLimit,
              action: "throw",
            });
            throw new TokenBudgetExceededError(
              sessionID,
              basis,
              policyLimit,
              `policy "${result.name}" limit`,
            );
          }
          if (result.level === "warn" && shouldWarn(`${sessionID}:policy:${result.name}`)) {
            safeToast({
              title: `Policy: ${result.name}`,
              message: result.message,
              variant: "warning",
            });
            logDebugEvent("policy.warn", {
              policyName: result.name,
              message: result.message,
              tokens: result.tokens,
              limit: result.limit,
              sessionID,
              budgetBasis: basis,
              action: "warn",
            });
          }
        }

        // Turn boundary: finalize the previous turn's budget basis into the
        // slope history, record the new agent, and run the slope alarm.
        const previousAgent = turnTracker.beginTurn(sessionID, agent, basis);
        checkSlopeAlarm(sessionID, previousAgent);
        trackSession(sessionID);

        await maybeWriteDiary("turn", sessionID, "pre-request", basis);

        logDebugEvent("limit.below", {
          sessionID,
          budgetBasis: basis,
          softLimit: limits.softLimit,
          hardLimit: limits.hardLimit,
          action: "continue",
        });
      } catch (err) {
        // Enforcement must never be swallowed: rethrow the limit error so the
        // awaited hook fails and the request is blocked. Anything else is
        // logged instead of silently discarded.
        if (err instanceof TokenBudgetExceededError) throw err;
        logDebugEvent("hook.error", {
          hook: "chat.message",
          sessionID,
          error: String(err),
        });
      }
    },

    // ── Compaction reset ────────────────────────────────────────────────────
    // After compaction the context is rebuilt, so stale token counts must not
    // keep the gate firing (which would "kill the context" on the next request).
    "experimental.session.compacting": async (input, output) => {
      try {
        output.context.push(
          "Preserve across compaction: the active task, user instructions, decisions, actionable errors, and the recent 5 turns. Condense completed issues. Truncate long tool logs, never assistant instructions.",
        );
        resetSessionState(input.sessionID);
        logDebugEvent("compaction.reset", { sessionID: input.sessionID });
      } catch (err) {
        logDebugEvent("hook.error", {
          hook: "experimental.session.compacting",
          sessionID: input.sessionID,
          error: String(err),
        });
      }
    },

    // ── Post-compaction reset ──────────────────────────────────────────────
    // `experimental.session.compacting` fires BEFORE the summarizer runs, so its
    // reset is undone by the summarizer's own usage events (step-finish /
    // assistant message), which report the OLD context size that is being
    // summarized away. This hook fires after the summary succeeds and before the
    // synthetic "continue" turn, so resetting here clears that stale count; the
    // continue turn then rebuilds a correct post-compaction baseline.
    //
    // If a request was blocked while compaction could not run yet (#102), the
    // generic synthetic "continue" turn is suppressed and the blocked text is
    // resent on the following idle transition instead.
    "experimental.compaction.autocontinue": async (input, output) => {
      try {
        resetSessionState(input.sessionID);
        logDebugEvent("compaction.autocontinue_reset", {
          sessionID: input.sessionID,
        });
        const blocked = blockedMessages.get(input.sessionID);
        if (blocked && blocked.texts.length > 0) {
          if (output) output.enabled = false;
          resendOnIdle.add(input.sessionID);
          logDebugEvent("compaction.resend_queued", {
            sessionID: input.sessionID,
            parts: blocked.texts.length,
          });
        }
      } catch (err) {
        logDebugEvent("hook.error", {
          hook: "experimental.compaction.autocontinue",
          sessionID: input.sessionID,
          error: String(err),
        });
      }
    },

    // ── Measurement only (fire-and-forget at the opencode level) ────────────
    event: async (input) => {
      try {
        const ev = input.event as unknown as {
          type?: string;
          properties?: Record<string, unknown>;
        };
        const type = ev.type;
        const props = ev.properties ?? {};

        // Idle transitions drive deferred compaction and blocked-message reposts
        // (#102). Summarize is never started from chat.message.
        if (type === "session.idle") {
          const idleSession =
            typeof props.sessionID === "string" ? props.sessionID : "";
          if (idleSession) void flushIdle(idleSession);
          return;
        }
        if (type === "session.status") {
          const statusSession =
            typeof props.sessionID === "string" ? props.sessionID : "";
          const status = props.status as { type?: string } | undefined;
          if (statusSession && status?.type === "idle") {
            void flushIdle(statusSession);
          }
          return;
        }

        if (type === "message.part.delta") {
          const sessionID =
            typeof props.sessionID === "string" ? props.sessionID : "";
          const partID =
            typeof props.partID === "string" ? props.partID : "unknown";
          const delta = props.delta;
          if (!sessionID || props.field !== "text" || typeof delta !== "string") {
            return;
          }

          const tokens = estimateTokens(delta);
          // Adopt the session before its metrics are written, so the
          // "untouched" check can still succeed on the first event.
          trackSession(sessionID);
          metrics.onTextDelta(sessionID, partID, delta);

          const turnTokens = turnTracker.addTokens(sessionID, tokens);
          checkPerTurnThreshold(sessionID, turnTokens);

          busPublisher
            .publish(sessionID, metrics.get(sessionID), config)
            .catch(() => {});
          return;
        }

        if (type === "message.part.updated") {
          const part = props.part as
            | {
                id?: string;
                sessionID?: string;
                type?: string;
                text?: string;
                tokens?: UsageTokens;
              }
            | undefined;
          if (!part) return;
          const sessionID =
            typeof part.sessionID === "string"
              ? part.sessionID
              : typeof props.sessionID === "string"
                ? props.sessionID
                : "";
          if (!sessionID) return;
          trackSession(sessionID);

          if (part.type === "text" && typeof part.text === "string") {
            // Full accumulated text: replaces the part's contribution.
            metrics.onTextPartUpdated(sessionID, part.id ?? "unknown", part.text);
            busPublisher
              .publish(sessionID, metrics.get(sessionID), config)
              .catch(() => {});
          } else if (part.type === "step-finish" && part.tokens) {
            const partID = part.id ?? `${sessionID}-step`;
            if (metrics.onStepFinish(sessionID, partID, part.tokens)) {
              busPublisher
                .publish(sessionID, metrics.get(sessionID), config)
                .catch(() => {});
            }
          }
          return;
        }

        if (type === "message.updated") {
          const info = props.info as
            | { role?: string; sessionID?: string; tokens?: UsageTokens }
            | undefined;
          if (
            !info ||
            info.role !== "assistant" ||
            typeof info.sessionID !== "string" ||
            !info.tokens
          ) {
            return;
          }
          trackSession(info.sessionID);
          metrics.onAssistantMessage(info.sessionID, info.tokens);
          busPublisher
            .publish(info.sessionID, metrics.get(info.sessionID), config)
            .catch(() => {});
        }
      } catch (err) {
        logDebugEvent("hook.error", {
          hook: "event",
          error: String(err),
        });
      }
    },

    tool: {
      token_meter_status: createTokenMeterTool(
        metrics,
        config,
        () => currentSessionID,
      ),
    },
  };
};

export default FourTokenBudgetGuardPlugin;
