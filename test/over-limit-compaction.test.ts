import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FourTokenBudgetGuardPlugin } from "../src/four-opencode-token-budget-guard";
import { TokenBudgetExceededError } from "../src/errors";

/**
 * Over-hard-limit behaviour (#102):
 * - a session above the hard limit is compacted instead of dead-ending;
 * - summarize is scheduled from `chat.message` but only STARTED on a
 *   `session.idle` transition (never concurrently with the prompt loop);
 * - when compaction cannot run, the request is blocked, its text is kept and
 *   reposted after compaction.
 */

interface Toast {
  body: { title: string; message: string; variant: string };
}

const ENV_KEYS = [
  "FOUR_TBG_SOFT_LIMIT",
  "FOUR_TBG_HARD_LIMIT",
  "FOUR_TBG_MAX_START_TOKENS",
  "FOUR_TBG_ENABLED",
  "FOUR_TBG_POLICIES",
  "FOUR_TBG_COMPACT_PCT",
  "FOUR_TBG_COMPACT_COOLDOWN_MS",
  "FOUR_TBG_COMPACT_TIMEOUT_MS",
  "XDG_DATA_HOME",
] as const;

const savedEnv: Record<string, string | undefined> = {};

function setupEnv(soft: number, hard: number, compactPct = 80): string {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.FOUR_TBG_SOFT_LIMIT = String(soft);
  process.env.FOUR_TBG_HARD_LIMIT = String(hard);
  process.env.FOUR_TBG_MAX_START_TOKENS = String(999_999_999);
  process.env.FOUR_TBG_ENABLED = "true";
  process.env.FOUR_TBG_COMPACT_PCT = String(compactPct);
  // Pin the timing knobs so cooldown assertions do not depend on defaults.
  process.env.FOUR_TBG_COMPACT_COOLDOWN_MS = "60000";
  process.env.FOUR_TBG_COMPACT_TIMEOUT_MS = "30000";
  delete process.env.FOUR_TBG_POLICIES;
  const dir = mkdtempSync(join(tmpdir(), "tbg-over-limit-"));
  process.env.XDG_DATA_HOME = dir;
  return dir;
}

function restoreEnv(dir: string): void {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(dir, { recursive: true, force: true });
}

type SummarizeOpts = { body?: { providerID?: string; modelID?: string; auto?: boolean } };

interface CtxOptions {
  toasts?: Toast[];
  summarize?: (opts: SummarizeOpts) => Promise<unknown>;
  promptAsync?: (opts: unknown) => Promise<unknown>;
}

function makeCtx(opts: CtxOptions = {}) {
  const toasts = opts.toasts ?? [];
  const summarizeCalls: SummarizeOpts[] = [];
  const promptCalls: Array<{ body?: { agent?: string; model?: unknown; parts?: unknown } }> = [];
  return {
    toasts,
    summarizeCalls,
    promptCalls,
    ctx: {
      directory: undefined,
      client: {
        app: { log: async () => {} },
        tui: {
          showToast: (t: Toast) => {
            toasts.push(t);
          },
        },
        config: { providers: async () => ({ data: { providers: [] } }) },
        session: {
          // Root session by default (no parentID).
          get: async () => ({ data: {} }),
          // Idle by default so compaction is allowed to start.
          status: async () => ({ data: {} }),
          summarize: async (o: SummarizeOpts) => {
            summarizeCalls.push(o);
            return opts.summarize ? opts.summarize(o) : true;
          },
          promptAsync: async (o: unknown) => {
            promptCalls.push(o as { body?: { agent?: string; model?: unknown; parts?: unknown } });
            return opts.promptAsync ? opts.promptAsync(o) : true;
          },
        },
      },
    },
  };
}

type ChatInput = {
  sessionID: string;
  agent?: string;
  model?: { providerID: string; modelID: string };
};
type ChatOutput = { parts: { type: string; text?: string }[] };
type ChatHook = (input: ChatInput, output?: ChatOutput) => Promise<void>;
type EventHook = (input: unknown) => Promise<void>;
type AutocontinueHook = (
  input: { sessionID: string },
  output?: { enabled: boolean },
) => Promise<void>;

function stepFinish(sessionID: string, inputTokens: number) {
  return {
    event: {
      type: "message.part.updated",
      properties: {
        sessionID,
        part: {
          id: `step-${Math.random()}`,
          sessionID,
          type: "step-finish",
          tokens: {
            input: inputTokens,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
        },
      },
    },
  };
}

function idle(sessionID: string) {
  return { event: { type: "session.idle", properties: { sessionID } } };
}

async function captureError(fn: () => Promise<void>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return err;
  }
}

async function tick(ms = 40): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe("over-hard-limit compaction (#102)", () => {
  let tmpDir: string | undefined;

  afterEach(() => {
    if (tmpDir) restoreEnv(tmpDir);
    tmpDir = undefined;
  });

  it("compacts above the hard limit instead of dead-ending the session", async () => {
    tmpDir = setupEnv(100, 200, 80);
    const { ctx, toasts, summarizeCalls } = makeCtx();
    const hooks = await FourTokenBudgetGuardPlugin(ctx as never);
    const eventHook = hooks.event as EventHook;
    const chatMessage = hooks["chat.message"] as ChatHook;

    const sessionID = `over-limit-${Date.now()}`;
    await eventHook(stepFinish(sessionID, 250)); // 250 > hard 200

    // The request is NOT blocked: it passes and only schedules compaction.
    const err = await captureError(() =>
      chatMessage({
        sessionID,
        agent: "build",
        model: { providerID: "p", modelID: "m" },
      }),
    );
    expect(err).toBeUndefined();

    // Never summarize from chat.message (races the prompt loop).
    await tick(50);
    expect(summarizeCalls).toHaveLength(0);

    // The toast tells the user what happens / what they can do.
    const hardToast = toasts.find((t) => t.body.title.includes("Hard Limit"));
    expect(hardToast).toBeDefined();
    expect(hardToast!.body.message).toContain("/compact");

    // On idle the deferred compaction starts.
    await eventHook(idle(sessionID));
    await tick();
    expect(summarizeCalls).toHaveLength(1);
    expect(summarizeCalls[0].body).toEqual({
      providerID: "p",
      modelID: "m",
      auto: true,
    });
  });

  it("blocks while a compaction is in flight and reposts the blocked message afterwards", async () => {
    tmpDir = setupEnv(100, 200, 80);
    let release!: (value: unknown) => void;
    const summarizeCalls: SummarizeOpts[] = [];
    const { ctx, promptCalls } = makeCtx({
      summarize: (o) => {
        summarizeCalls.push(o);
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    });
    const hooks = await FourTokenBudgetGuardPlugin(ctx as never);
    const eventHook = hooks.event as EventHook;
    const chatMessage = hooks["chat.message"] as ChatHook;
    const autocontinue = hooks["experimental.compaction.autocontinue"] as AutocontinueHook;

    const sessionID = `over-limit-resend-${Date.now()}`;
    await eventHook(stepFinish(sessionID, 250));

    // First request passes and schedules compaction.
    const first = await captureError(() =>
      chatMessage({
        sessionID,
        agent: "build",
        model: { providerID: "p", modelID: "m" },
      }),
    );
    expect(first).toBeUndefined();

    // Idle starts the summarize, which is still running...
    await eventHook(idle(sessionID));
    await tick();
    expect(summarizeCalls).toHaveLength(1);

    // ...so a request during compaction is blocked, and its text is kept.
    const blockedText = "please continue with the fix";
    const second = await captureError(() =>
      chatMessage(
        { sessionID, agent: "build", model: { providerID: "p", modelID: "m" } },
        { parts: [{ type: "text", text: blockedText }] },
      ),
    );
    expect(second).toBeInstanceOf(TokenBudgetExceededError);

    // A repeat idle must not start a second concurrent summarize.
    await eventHook(idle(sessionID));
    await tick();
    expect(summarizeCalls).toHaveLength(1);

    // Compaction finishes; opencode calls autocontinue before the synthetic turn.
    release(true);
    await tick();
    const out = { enabled: true };
    await autocontinue({ sessionID }, out);
    // The generic "continue" turn is replaced by the blocked message.
    expect(out.enabled).toBe(false);

    // The next idle reposts the blocked message.
    await eventHook(idle(sessionID));
    await tick();
    expect(promptCalls).toHaveLength(1);
    const body = promptCalls[0].body;
    expect(body?.agent).toBe("build");
    expect(body?.model).toEqual({ providerID: "p", modelID: "m" });
    expect(body?.parts).toEqual([{ type: "text", text: blockedText }]);
  });

  it("blocks after a failed compaction inside the cooldown and does not retry-storm", async () => {
    tmpDir = setupEnv(100, 200, 80);
    const { ctx, toasts, summarizeCalls } = makeCtx({
      summarize: async () => {
        throw new Error("summarize failed");
      },
    });
    const hooks = await FourTokenBudgetGuardPlugin(ctx as never);
    const eventHook = hooks.event as EventHook;
    const chatMessage = hooks["chat.message"] as ChatHook;

    const sessionID = `over-limit-failed-${Date.now()}`;
    await eventHook(stepFinish(sessionID, 250));

    // First request passes and schedules; compaction fails on idle.
    const first = await captureError(() =>
      chatMessage({
        sessionID,
        agent: "build",
        model: { providerID: "p", modelID: "m" },
      }),
    );
    expect(first).toBeUndefined();
    await eventHook(idle(sessionID));
    await tick();
    expect(summarizeCalls).toHaveLength(1);

    // Next request is blocked (cooldown after failure) and names the way out.
    const second = await captureError(() =>
      chatMessage(
        { sessionID, agent: "build", model: { providerID: "p", modelID: "m" } },
        { parts: [{ type: "text", text: "still there?" }] },
      ),
    );
    expect(second).toBeInstanceOf(TokenBudgetExceededError);
    const hardToast = toasts.find((t) => t.body.title.includes("Hard Limit"));
    expect(hardToast).toBeDefined();
    expect(hardToast!.body.message).toContain("/compact");

    // No retry-storm: a further idle does not call summarize again.
    await eventHook(idle(sessionID));
    await tick();
    expect(summarizeCalls).toHaveLength(1);
  });

  it("blocks on the hard limit when a successful compaction is still cooling down", async () => {
    tmpDir = setupEnv(100, 200, 80);
    const { ctx, summarizeCalls } = makeCtx();
    const hooks = await FourTokenBudgetGuardPlugin(ctx as never);
    const eventHook = hooks.event as EventHook;
    const chatMessage = hooks["chat.message"] as ChatHook;

    const sessionID = `over-limit-success-cooldown-${Date.now()}`;
    await eventHook(stepFinish(sessionID, 250));

    // First request passes and schedules; compaction succeeds on idle, but the
    // tracked basis stays above the hard limit (no reset event in this unit).
    const first = await captureError(() =>
      chatMessage({
        sessionID,
        agent: "build",
        model: { providerID: "p", modelID: "m" },
      }),
    );
    expect(first).toBeUndefined();
    await eventHook(idle(sessionID));
    await tick();
    expect(summarizeCalls).toHaveLength(1);

    // Another request inside the cooldown must be blocked: no compaction will
    // run now, so the hard limit has to be enforced instead of silently passed.
    const second = await captureError(() =>
      chatMessage({
        sessionID,
        agent: "build",
        model: { providerID: "p", modelID: "m" },
      }),
    );
    expect(second).toBeInstanceOf(TokenBudgetExceededError);
  });
});
