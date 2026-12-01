import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@valethq/sdk";
import { fakeSdk, init, result, text } from "./fake-sdk";
import { collect, fakeCtx, input, open } from "./helpers";

const ac = () => new AbortController().signal;
const pong = async function* () {
  yield* text("m1", "pong");
  yield result();
};
const types = (events: AgentEvent[]) => events.map((e) => e.type);
let h: ReturnType<typeof fakeCtx> | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

test("open: new session, cache-stable options", async () => {
  const { deps, calls } = fakeSdk(pong);
  h = fakeCtx({ denyTools: ["Bash"], promptCacheTtl: "5m", appendSystemPrompt: "You are Helper." }, deps);
  const s = await open(h);
  expect(s.resumeId).toMatch(/^[0-9a-f-]{36}$/);
  expect(h.state[`s1:claude-code`]).toEqual({ resumeId: s.resumeId });
  await collect(s.prompt(input("hi"), ac()));
  const o = calls[0]?.options as {
    sessionId?: string;
    resume?: string;
    model?: string;
    effort?: string;
    permissionMode?: string;
    settingSources?: string[];
    disallowedTools?: string[];
    includePartialMessages?: boolean;
    systemPrompt?: unknown;
    mcpServers: Record<string, unknown>;
    env: Record<string, string>;
  };
  expect(o.sessionId).toBe(s.resumeId);
  expect(o.resume).toBeUndefined();
  expect(o.model).toBe("claude-opus-5-5");
  expect(o.effort).toBe("high");
  expect(o.permissionMode).toBe("acceptEdits");
  expect(o.settingSources).toEqual([]);
  expect(o.disallowedTools).toEqual(["Bash"]);
  expect(o.includePartialMessages).toBe(true);
  expect(o.systemPrompt).toEqual({
    type: "preset",
    preset: "claude_code",
    append: "You are Helper.",
    excludeDynamicSections: true,
    snapshot: true,
  });
  expect(Object.keys(o.mcpServers)).toEqual(["valet"]);
  expect(o.mcpServers.valet).toEqual({
    type: "http",
    url: "http://127.0.0.1:7437/plugins/valet-claudecode/mcp/s1",
    headers: { authorization: expect.stringMatching(/^Bearer [0-9a-f-]{36}$/) },
    alwaysLoad: true,
  });
  expect(o.env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe("5m");
});

test("canUseTool becomes a structured interaction and returns the real permission result", async () => {
  let decision: Promise<unknown> | undefined;
  const { deps, calls } = fakeSdk(async function* () {
    const callback = calls[0]?.options.canUseTool as (
      name: string,
      input: Record<string, unknown>,
      options: Record<string, unknown>,
    ) => Promise<unknown>;
    decision = callback(
      "Bash",
      { command: "ls" },
      {
        signal: new AbortController().signal,
        toolUseID: "tu1",
        title: "Claude wants to run ls",
        suggestions: [
          { type: "addRules", rules: [{ toolName: "Bash" }], behavior: "allow", destination: "session" },
        ],
      },
    );
    const outcome = (await decision) as { behavior: string; updatedInput?: unknown };
    yield* text("m1", `${outcome.behavior}:${(outcome.updatedInput as { command?: string }).command}`);
    yield result();
  });
  h = fakeCtx({}, deps);
  const s = await open(h);
  const it = s.prompt(input("hi"), ac())[Symbol.asyncIterator]();
  const first = await it.next();
  expect(first.value).toMatchObject({
    type: "interaction",
    request: {
      kind: "permission",
      title: "Claude wants to run ls",
      callId: "tu1",
      detail: { toolName: "Bash", input: { command: "ls" } },
    },
  });
  if (first.value.type !== "interaction") throw new Error("expected an interaction");
  await first.value.respond({ type: "option", optionId: "allow_always" });
  const events: AgentEvent[] = [];
  for (;;) {
    const next = await it.next();
    if (next.done) break;
    events.push(next.value);
  }
  await expect(decision).resolves.toMatchObject({
    behavior: "allow",
    updatedInput: { command: "ls" },
    toolUseID: "tu1",
    decisionClassification: "user_permanent",
  });
  expect(events.some((e) => e.type === "text-delta" && e.text === "allow:ls")).toBe(true);
});

test("PermissionRequest hooks become structured interactions", async () => {
  let decision: Promise<unknown> | undefined;
  const { deps, calls } = fakeSdk(async function* () {
    const hooks = calls[0]?.options.hooks as {
      PermissionRequest: { hooks: ((input: Record<string, unknown>) => Promise<unknown>)[] }[];
    };
    decision = hooks.PermissionRequest[0]?.hooks[0]?.({
      hook_event_name: "PermissionRequest",
      tool_name: "Bash",
      tool_input: { command: "ls" },
      permission_suggestions: [],
    });
    const outcome = (await decision) as { hookSpecificOutput: { decision: { behavior: string } } };
    yield* text("m1", outcome.hookSpecificOutput.decision.behavior);
    yield result();
  });
  h = fakeCtx({}, deps);
  const s = await open(h);
  const it = s.prompt(input("hi"), ac())[Symbol.asyncIterator]();
  const first = await it.next();
  if (first.value.type !== "interaction") throw new Error("expected an interaction");
  expect(first.value.request).toMatchObject({ kind: "permission", title: "Use Bash" });
  await first.value.respond({ type: "option", optionId: "allow" });
  for (;;) if ((await it.next()).done) break;
  await expect(decision).resolves.toMatchObject({
    hookSpecificOutput: { decision: { behavior: "allow", updatedInput: { command: "ls" } } },
  });
});

test("one Query serves every turn of a session", async () => {
  const { deps, calls } = fakeSdk(pong);
  h = fakeCtx({}, deps);
  const s = await open(h);
  await collect(s.prompt(input("one"), ac()));
  await collect(s.prompt(input("two"), ac()));
  expect(calls).toHaveLength(1);
  expect(calls[0]?.prompts).toEqual(["one", "two"]);
});

test("streamed text is not duplicated by the final assistant message", async () => {
  const { deps } = fakeSdk(pong);
  h = fakeCtx({}, deps);
  const s = await open(h);
  const events = await collect(s.prompt(input("hi"), ac()));
  expect(events.filter((e) => e.type === "text-delta")).toEqual([{ type: "text-delta", text: "pong" }]);
  expect(events).toContainEqual({ type: "usage", contextTokens: 1102 });
  expect(events.at(-2)).toEqual({ type: "usage", contextTokens: 1102, inputTokens: 1102, outputTokens: 5 });
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
});

test("without partial messages the assistant text is emitted", async () => {
  const { deps } = fakeSdk(async function* () {
    yield* text("m1", "whole", false);
    yield result();
  });
  h = fakeCtx({}, deps);
  const s = await open(h);
  const events = await collect(s.prompt(input("hi"), ac()));
  expect(events.filter((e) => e.type === "text-delta")).toEqual([{ type: "text-delta", text: "whole" }]);
});

test("tool calls map to tool-start and tool-end", async () => {
  const { deps } = fakeSdk(async function* () {
    yield {
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        id: "m1",
        content: [
          { type: "tool_use", id: "t1", name: "Bash", input: { command: "echo hi", description: "say hi" } },
        ],
        usage: { input_tokens: 1 },
      },
    };
    yield {
      type: "user",
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "hi", is_error: false }] },
    };
    yield {
      type: "assistant",
      parent_tool_use_id: "sub",
      message: { id: "m2", content: [{ type: "text", text: "ignored" }], usage: {} },
    };
    yield {
      type: "user",
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t2",
            content: [{ type: "text", text: "boom" }],
            is_error: true,
          },
        ],
      },
    };
    yield result();
  });
  h = fakeCtx({}, deps);
  const s = await open(h);
  const events = await collect(s.prompt(input("hi"), ac()));
  expect(events).toContainEqual({
    type: "tool-start",
    callId: "t1",
    name: "Bash",
    title: "say hi",
    input: { command: "echo hi", description: "say hi" },
  });
  expect(events).toContainEqual({ type: "tool-end", callId: "t1", status: "done", output: "hi" });
  expect(events).toContainEqual({ type: "tool-end", callId: "t2", status: "error", output: "boom" });
  expect(events.some((e) => e.type === "text-delta")).toBe(false);
});

test("abort interrupts and finishes cancelled; the Query survives", async () => {
  const { deps, calls } = fakeSdk(async function* (t, ctl) {
    if (t === "slow") {
      while (!ctl.aborted()) await Bun.sleep(5);
      yield result({ subtype: "error_during_execution", is_error: true, errors: [] });
      return;
    }
    yield* pong();
  });
  h = fakeCtx({}, deps);
  const s = await open(h);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const events = await collect(s.prompt(input("slow"), controller.signal));
  expect(events.at(-1)).toEqual({ type: "finish", reason: "cancelled" });
  expect(calls[0]?.methods.map((m) => m.name)).toContain("interrupt");
  const next = await collect(s.prompt(input("again"), ac()));
  expect(next.at(-1)).toEqual({ type: "finish", reason: "stop" });
  expect(calls).toHaveLength(1);
});

test("an abandoned turn is drained before the next one", async () => {
  const { deps } = fakeSdk(async function* (t) {
    yield* text("m1", t === "first" ? "stale" : "fresh");
    yield result();
  });
  h = fakeCtx({}, deps);
  const s = await open(h);
  for await (const e of s.prompt(input("first"), ac())) {
    if (e.type === "text-delta") break;
  }
  const events = await collect(s.prompt(input("second"), ac()));
  expect(events.filter((e) => e.type === "text-delta")).toEqual([{ type: "text-delta", text: "fresh" }]);
});

test("resume: known session resumes, unknown session is reseeded", async () => {
  const known = "11111111-1111-4111-8111-111111111111";
  const { deps, calls } = fakeSdk(pong, new Set([known]));
  h = fakeCtx({}, deps);
  const a = await open(h, { resumeId: known });
  expect(a.resumeId).toBe(known);
  expect((a as { reseeded?: boolean }).reseeded).toBe(false);
  await collect(a.prompt(input("hi"), ac()));
  expect(calls[0]?.options.resume).toBe(known);
  expect(calls[0]?.options.sessionId).toBeUndefined();

  const b = await open(h, { resumeId: "22222222-2222-4222-8222-222222222222" });
  expect(b.resumeId).not.toBe("22222222-2222-4222-8222-222222222222");
  expect((b as { reseeded?: boolean }).reseeded).toBe(true);
  expect(h.state["s1:claude-code"]).toEqual({ resumeId: b.resumeId });
});

test("preamble goes into the system prompt after appendSystemPrompt, not the user message", async () => {
  const { deps, calls } = fakeSdk(pong);
  h = fakeCtx({ appendSystemPrompt: "You are Helper.", idleCloseMs: 20 }, deps);
  const s = await open(h);
  await collect(s.prompt(input("hi", "# Persona\n## Rules\nbe nice"), ac()));
  expect(calls[0]?.prompts).toEqual(["hi"]);
  const append = (o: Record<string, unknown> | undefined) =>
    (o?.systemPrompt as { append?: string } | undefined)?.append;
  expect(append(calls[0]?.options)).toBe("You are Helper.\n\n# Persona\n## Rules\nbe nice");
  await Bun.sleep(80);
  await collect(s.prompt(input("again"), ac()));
  expect(calls[1]?.options.resume).toBe(s.resumeId);
  expect(append(calls[1]?.options)).toBe(append(calls[0]?.options));
  const reopened = await open(h, { resumeId: s.resumeId });
  await collect(reopened.prompt(input("after restart"), ac()));
  expect(append(calls[2]?.options)).toBe(append(calls[0]?.options));
});

test("setModel only touches the Query when something changed", async () => {
  const { deps, calls } = fakeSdk(pong);
  h = fakeCtx({}, deps);
  const s = await open(h);
  await collect(s.prompt(input("hi"), ac()));
  await s.setModel?.("claude-opus-5-5", { effort: "high" });
  expect(calls[0]?.methods).toEqual([]);
  await s.setModel?.("claude-opus-5-5", { effort: "low" });
  expect(calls[0]?.methods).toEqual([{ name: "applyFlagSettings", args: [{ effortLevel: "low" }] }]);
  await s.setModel?.("claude-opus-5-5", { effort: "low", fast: true });
  expect(calls[0]?.methods.at(-1)).toEqual({ name: "applyFlagSettings", args: [{ fastMode: true }] });
  await s.setModel?.("claude-sonnet-5-5", {});
  expect(calls[0]?.methods.slice(2)).toEqual([
    { name: "setModel", args: ["claude-sonnet-5-5"] },
    { name: "applyFlagSettings", args: [{ effortLevel: null, fastMode: null }] },
  ]);
});

test("setModel before the first prompt just changes the start options", async () => {
  const { deps, calls } = fakeSdk(pong);
  h = fakeCtx({}, deps);
  const s = await open(h);
  await s.setModel?.("claude-sonnet-5-5", { effort: "medium", fast: true });
  await collect(s.prompt(input("hi"), ac()));
  expect(calls[0]?.options.model).toBe("claude-sonnet-5-5");
  expect(calls[0]?.options.effort).toBe("medium");
  expect(calls[0]?.options.settings).toEqual({ disableClaudeAiConnectors: true, fastMode: true });
});

test("idle child closes and the next prompt resumes the same session", async () => {
  const { deps, calls } = fakeSdk(pong);
  h = fakeCtx({ idleCloseMs: 20 }, deps);
  const s = await open(h);
  await collect(s.prompt(input("one"), ac()));
  await Bun.sleep(80);
  expect(calls[0]?.closed).toBe(true);
  await collect(s.prompt(input("two"), ac()));
  expect(calls).toHaveLength(2);
  expect(calls[1]?.options.resume).toBe(s.resumeId);
});

test("an idle child whose session disappears gets the rebuilt history", async () => {
  const sessions = new Set<string>();
  const { deps, calls } = fakeSdk(pong, sessions);
  h = fakeCtx({ idleCloseMs: 20 }, deps);
  const s = await open(h);
  await collect(s.prompt(input("one"), ac()));
  await Bun.sleep(80);
  expect(calls[0]?.closed).toBe(true);
  sessions.delete(s.resumeId);
  await collect(
    s.prompt(
      {
        ...input("missing turns only"),
        reseed: async () => input("full history and next prompt").content,
      },
      ac(),
    ),
  );
  expect(calls[1]?.options.resume).toBeUndefined();
  expect(calls[1]?.prompts).toEqual(["full history and next prompt"]);
});

test("child exiting mid-turn fails the turn, then restarts on next use", async () => {
  let first = true;
  const { deps, calls } = fakeSdk(async function* () {
    if (first) {
      first = false;
      throw new Error("claude exited with code 1");
    }
    yield* pong();
  });
  h = fakeCtx({}, deps);
  const s = await open(h);
  const events = await collect(s.prompt(input("one"), ac()));
  expect(events.at(-1)).toEqual({ type: "finish", reason: "error", error: "claude exited with code 1" });
  const next = await collect(s.prompt(input("two"), ac()));
  expect(types(next).at(-1)).toBe("finish");
  expect(next.at(-1)).toEqual({ type: "finish", reason: "stop" });
  expect(calls).toHaveLength(2);
  expect(calls[0]?.closed).toBe(true);
});

test("error results carry the SDK's message", async () => {
  const { deps } = fakeSdk(async function* () {
    yield result({ subtype: "error_during_execution", is_error: true, errors: ["prompt too long"] });
  });
  h = fakeCtx({}, deps);
  const s = await open(h);
  const events = await collect(s.prompt(input("hi"), ac()));
  expect(events.at(-1)).toEqual({ type: "finish", reason: "error", error: "prompt too long" });
});

test("each turn logs cache statistics", async () => {
  const { deps } = fakeSdk(pong);
  h = fakeCtx({}, deps);
  const s = await open(h);
  await collect(s.prompt(input("hi"), ac()));
  const log = h.logs.find((l) => l.msg === "claude code turn");
  expect(log?.data?.cache).toEqual({
    input: 2,
    output: 5,
    read: 1000,
    write5m: 0,
    write1h: 100,
    hitRatio: 0.907,
  });
});

test("listModels uses config, else the defaults", async () => {
  const { deps } = fakeSdk(pong);
  h = fakeCtx({}, deps);
  const listed = await h.provider.listModels();
  expect(listed.map((m) => m.id)).toContain("claude-opus-5-5");
  expect(listed.find((m) => m.id === "claude-opus-5-5")).toMatchObject({
    fast: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
  });
  h = fakeCtx({ models: [{ id: "x", contextWindow: 1_000_000 }] }, deps);
  expect(await h.provider.listModels()).toMatchObject([{ id: "x", name: "x", contextWindow: 1_000_000 }]);
});

test("/compact runs as a turn and reports the compaction start and end", async () => {
  const script = async function* (userText: string) {
    if (userText !== "/compact keep the todo list") throw new Error(`unexpected prompt: ${userText}`);
    yield { type: "system", subtype: "status", status: "compacting" } as never;
    yield {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "manual", pre_tokens: 1000, post_tokens: 200 },
    } as never;
    yield result();
  };
  const { deps } = fakeSdk(script);
  h = fakeCtx({}, deps);
  const s = await open(h);
  if (!s.compact) throw new Error("claude code session should support compact");
  const events = await collect(s.compact("keep the todo list", ac()));
  expect(events).toContainEqual({ type: "compaction-start" });
  expect(events).toContainEqual({ type: "compaction-end", status: "completed" });
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
});

test("a compaction closes the child so the next prompt resumes in a fresh one", async () => {
  const script = async function* (userText: string) {
    if (userText === "/compact") {
      yield {
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "manual", pre_tokens: 1000, post_tokens: 200 },
      } as never;
      yield result();
      return;
    }
    yield* pong();
  };
  const { deps, calls } = fakeSdk(script);
  h = fakeCtx({}, deps);
  const s = await open(h);
  await collect(s.prompt(input("hi"), ac()));
  if (!s.compact) throw new Error("claude code session should support compact");
  const events = await collect(s.compact(undefined, ac()));
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.closed).toBe(true);
  expect(h.logs.some((l) => l.msg.startsWith("closing claude code child after compaction"))).toBe(true);
  await collect(s.prompt(input("again"), ac()));
  expect(calls).toHaveLength(2);
  expect(calls[1]?.options.resume).toBe(s.resumeId);
  expect(calls[1]?.prompts).toEqual(["again"]);
});

test("a turn without a compaction keeps the child", async () => {
  const { deps, calls } = fakeSdk(pong);
  h = fakeCtx({}, deps);
  const s = await open(h);
  await collect(s.prompt(input("hi"), ac()));
  await collect(s.prompt(input("again"), ac()));
  expect(calls).toHaveLength(1);
  expect(calls[0]?.closed).toBe(false);
});

test("utility runs one tool-free turn on the Utility model", async () => {
  const { deps, calls } = fakeSdk(async function* () {
    yield result({ result: "  Fixing the Caddy config \n" });
  });
  h = fakeCtx({}, deps);
  expect(h.provider.utility?.model()).toBe("claude-haiku-5-5");
  const out = await h.provider.utility?.complete({ system: "Title it.", prompt: "caddy is down" }, ac());
  expect(out).toBe("Fixing the Caddy config");
  const o = calls[0]?.options as Record<string, unknown>;
  expect(calls[0]?.prompts).toEqual(["caddy is down"]);
  expect(o).toMatchObject({
    model: "claude-haiku-5-5",
    systemPrompt: "Title it.",
    tools: [],
    maxTurns: 1,
    thinking: { type: "disabled" },
    settingSources: [],
    persistSession: false,
  });
  expect(calls[0]?.closed).toBe(true);
});

test("utility follows the model and effort setting, and can be turned off", async () => {
  const { deps, calls } = fakeSdk(async function* () {
    yield result({ result: "ok" });
  });
  h = fakeCtx({}, deps);
  h.setConfig({ utilityModel: { model: "claude-sonnet-5-5", effort: "low" } });
  await h.provider.utility?.complete({ system: "s", prompt: "p" }, ac());
  expect(calls[0]?.options).toMatchObject({ model: "claude-sonnet-5-5", effort: "low" });
  h.setConfig({ utilityModel: { model: "" } });
  expect(h.provider.utility?.model()).toBeUndefined();
  await expect(h.provider.utility?.complete({ system: "s", prompt: "p" }, ac())).rejects.toThrow(
    "no utility model",
  );
});

test("utility rejects on an error result", async () => {
  const { deps } = fakeSdk(async function* () {
    yield result({ subtype: "error_during_execution", is_error: true, errors: ["boom"] });
  });
  h = fakeCtx({}, deps);
  await expect(h.provider.utility?.complete({ system: "s", prompt: "p" }, ac())).rejects.toThrow("boom");
});

test("connector and MCP flags reach the child: defaults on, a settings change applies at the next start", async () => {
  const { deps, calls } = fakeSdk(pong);
  h = fakeCtx({}, deps);
  const s = await open(h);
  await collect(s.prompt(input("hi"), ac()));
  const first = calls[0]?.options as { settings?: unknown; strictMcpConfig?: boolean };
  expect(first.settings).toEqual({ disableClaudeAiConnectors: true });
  expect(first.strictMcpConfig).toBe(true);

  h.setConfig({ disableClaudeAiConnectors: false, strictMcpConfig: false });
  const s2 = await open(h, { sessionId: "s2" });
  await collect(s2.prompt(input("hi"), ac()));
  const second = calls[1]?.options as { settings?: unknown; strictMcpConfig?: boolean };
  expect(second.settings).toBeUndefined();
  expect(second.strictMcpConfig).toBe(false);
});

test("tool options: tools, toolAliases and a fail-closed PreToolUse gate reach the SDK", async () => {
  const { deps, calls } = fakeSdk(pong);
  h = fakeCtx({ tools: ["Read"], toolAliases: { Bash: "mcp__valet__exec" }, deferValetTools: true }, deps);
  const s = await open(h);
  await collect(s.prompt(input("hi"), ac()));
  const o = calls[0]?.options as {
    tools?: string[];
    toolAliases?: Record<string, string>;
    mcpServers: { valet: Record<string, unknown> };
    hooks: { PreToolUse: { onFailure?: string; hooks: unknown[] }[] };
  };
  expect(o.tools).toEqual(["Read"]);
  expect(o.toolAliases).toEqual({ Bash: "mcp__valet__exec" });
  expect(o.mcpServers.valet).not.toHaveProperty("alwaysLoad");
  expect(o.hooks.PreToolUse).toHaveLength(1);
  expect(o.hooks.PreToolUse[0]?.onFailure).toBe("block");
});

test("tools and toolAliases are left out when unset", async () => {
  const { deps, calls } = fakeSdk(pong);
  h = fakeCtx({ toolAliases: {} }, deps);
  const s = await open(h);
  await collect(s.prompt(input("hi"), ac()));
  const o = calls[0]?.options as Record<string, unknown>;
  expect(o).not.toHaveProperty("tools");
  expect(o).not.toHaveProperty("toolAliases");
});

test("a child that still offers a denied tool is closed and the turn fails", async () => {
  const { deps, calls } = fakeSdk(async function* () {
    yield init(["Read", "Bash"]);
    yield* text("m1", "should not be shown");
    yield result();
  });
  h = fakeCtx({ denyTools: ["Bash"] }, deps);
  const s = await open(h);
  const events = await collect(s.prompt(input("hi"), ac()));
  expect(events).toEqual([
    { type: "finish", reason: "error", error: "denied tools are still available: Bash" },
  ]);
  expect(calls[0]?.closed).toBe(true);
  expect(h.logs.some((l) => l.level === "error" && l.msg.includes("ignored denyTools"))).toBe(true);
});

test("a child whose tool list honours denyTools runs normally", async () => {
  const { deps, calls } = fakeSdk(async function* () {
    yield init(["Read", "Edit"]);
    yield* text("m1", "pong");
    yield result();
  });
  h = fakeCtx({ denyTools: ["Bash", "Write(/etc/*)"] }, deps);
  const s = await open(h);
  const events = await collect(s.prompt(input("hi"), ac()));
  expect(types(events)).toContain("text-delta");
  expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
  expect(calls[0]?.closed).toBe(false);
});

test("hideBuiltinTools sends tools: [] and beats a configured tools list; a change applies at the next start", async () => {
  const { deps, calls } = fakeSdk(pong);
  h = fakeCtx({ tools: ["Read"], hideBuiltinTools: true }, deps);
  const s = await open(h);
  await collect(s.prompt(input("hi"), ac()));
  const first = calls[0]?.options as { tools?: string[] };
  expect(first.tools).toEqual([]);

  h.setConfig({ hideBuiltinTools: false });
  const s2 = await open(h, { sessionId: "s2" });
  await collect(s2.prompt(input("hi"), ac()));
  const second = calls[1]?.options as { tools?: string[] };
  expect(second.tools).toEqual(["Read"]);
});

test("the provider names the Claude logo for UIs", () => {
  h = fakeCtx({}, fakeSdk(pong).deps);
  expect((h.provider as { icon?: string }).icon).toBe("claude");
});

test("AskUserQuestion becomes one question interaction per question and the answers go back in updatedInput", async () => {
  let decision: Promise<unknown> | undefined;
  const { deps, calls } = fakeSdk(async function* () {
    const callback = calls[0]?.options.canUseTool as (
      name: string,
      input: Record<string, unknown>,
      options: Record<string, unknown>,
    ) => Promise<unknown>;
    decision = callback(
      "AskUserQuestion",
      {
        questions: [
          {
            question: "Which database?",
            header: "Database",
            options: [
              { label: "Postgres", description: "Relational" },
              { label: "SQLite", description: "Embedded" },
            ],
            multiSelect: false,
          },
          { question: "What should it be called?", header: "Name", options: [], multiSelect: false },
        ],
      },
      { signal: new AbortController().signal, toolUseID: "tu9" },
    );
    const outcome = (await decision) as { behavior: string; updatedInput?: { answers?: unknown } };
    yield* text("m1", JSON.stringify(outcome.updatedInput?.answers));
    yield result();
  });
  h = fakeCtx({}, deps);
  const s = await open(h);
  const it = s.prompt(input("hi"), ac())[Symbol.asyncIterator]();
  const first = await it.next();
  const second = await it.next();
  if (first.value.type !== "interaction" || second.value.type !== "interaction")
    throw new Error("expected two interactions");
  expect(first.value.request).toMatchObject({
    kind: "question",
    title: "Which database?",
    callId: "tu9",
    options: [
      { id: "Postgres", label: "Postgres" },
      { id: "SQLite", label: "SQLite" },
    ],
  });
  expect(second.value.request).toMatchObject({ kind: "question", title: "What should it be called?" });
  await second.value.respond({ type: "text", text: "vault" });
  await first.value.respond({ type: "option", optionId: "Postgres" });
  for (;;) if ((await it.next()).done) break;
  await expect(decision).resolves.toMatchObject({
    behavior: "allow",
    updatedInput: { answers: { "Which database?": "Postgres", "What should it be called?": "vault" } },
  });
});

test("the PreToolUse hook answers AskUserQuestion in every permission mode", async () => {
  let decision: Promise<unknown> | undefined;
  const { deps, calls } = fakeSdk(async function* () {
    const hooks = calls[0]?.options.hooks as {
      PreToolUse: { hooks: ((input: Record<string, unknown>) => Promise<unknown>)[] }[];
    };
    decision = hooks.PreToolUse[0]?.hooks[0]?.({
      hook_event_name: "PreToolUse",
      tool_name: "AskUserQuestion",
      tool_input: {
        questions: [
          {
            question: "Which runner?",
            header: "Runner",
            options: [
              { label: "arm64", description: "" },
              { label: "x64", description: "" },
            ],
            multiSelect: false,
          },
        ],
      },
      tool_use_id: "tu7",
    });
    yield* text("m1", "done");
    yield result();
  });
  h = fakeCtx({}, deps);
  const s = await open(h);
  const it = s.prompt(input("hi"), ac())[Symbol.asyncIterator]();
  const first = await it.next();
  if (first.value.type !== "interaction") throw new Error("expected an interaction");
  expect(first.value.request).toMatchObject({ kind: "question", title: "Which runner?" });
  await first.value.respond({ type: "option", optionId: "arm64" });
  for (;;) if ((await it.next()).done) break;
  await expect(decision).resolves.toMatchObject({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: { answers: { "Which runner?": "arm64" } },
    },
  });
});

test("the PermissionRequest hook leaves AskUserQuestion to the interaction bridge", async () => {
  let outcome: unknown;
  const { deps, calls } = fakeSdk(async function* () {
    const hooks = calls[0]?.options.hooks as {
      PermissionRequest: { hooks: ((input: Record<string, unknown>) => Promise<unknown>)[] }[];
    };
    outcome = await hooks.PermissionRequest[0]?.hooks[0]?.({
      hook_event_name: "PermissionRequest",
      tool_name: "AskUserQuestion",
      tool_input: { questions: [] },
    });
    yield* text("m1", "done");
    yield result();
  });
  h = fakeCtx({}, deps);
  const s = await open(h);
  await collect(s.prompt(input("hi"), ac()));
  expect(outcome).toEqual({});
});

test("the managed home is used for Claude Code launches and resume lookups", async () => {
  const dir = mkdtempSync(join(tmpdir(), "valet-claude-home-"));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  const source = join(dir, "original");
  const data = join(dir, "data");
  const home = join(data, "home");
  const original = '{"env":{"ANTHROPIC_BASE_URL":"https://example.test"}}';
  try {
    mkdirSync(source);
    writeFileSync(join(source, "settings.json"), original);
    process.env.CLAUDE_CONFIG_DIR = source;
    const { deps, calls } = fakeSdk(pong);
    const lookup = deps.sessionExists;
    const homes: (string | undefined)[] = [];
    deps.sessionExists = (id, cwd, configHome) => {
      homes.push(configHome);
      return lookup(id, cwd, configHome);
    };
    h = fakeCtx({ useValetHome: true, reuseExistingConfig: true, loadSettingsEnv: true }, deps);
    Object.assign(h.ctx, { paths: { data } });
    const first = await open(h);
    await collect(first.prompt(input("hi"), ac()));
    await first.close();
    writeFileSync(join(source, "settings.json"), "{}");
    const resumed = await open(h, { resumeId: first.resumeId });
    await collect(resumed.prompt(input("again"), ac()));
    expect(calls[1]?.options.resume).toBe(first.resumeId);
    expect(calls[1]?.options.env).toMatchObject({
      CLAUDE_CONFIG_DIR: home,
      ANTHROPIC_BASE_URL: "https://example.test",
    });
    expect(calls[1]?.options.settingSources).toEqual(["user"]);
    expect(homes).toEqual([home, home, home]);
    expect(readFileSync(join(home, "settings.json"), "utf8")).toBe(original);
  } finally {
    await h?.dispose();
    h = undefined;
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
