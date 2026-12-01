import type {
  HookCallback,
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  AgentEvent,
  AgentInteractionRequest,
  AgentInteractionResponse,
  AgentSession,
  Logger,
  McpServerEntry,
  ModelContent,
  ModelOptions,
  ToolSurface,
} from "@valethq/sdk";
import { cacheStats, type claudeRuntime } from "./cache";
import { InputQueue } from "./channel";
import type { ClaudeCodeConfig, Effort, PermissionMode } from "./config";
import { mapMessage, mapResult, newTurnState } from "./events";
import { asEffort } from "./models";
import type { SdkDeps } from "./sdk";
import { answerOf, ASK_USER_QUESTION, questionsOf } from "./questions";
import { leakedTools } from "./tools";

/** Tool names of valet's MCP server ("valet", see provider.ts) as Claude Code reports them. */
const VALET_TOOL_PREFIX = "mcp__valet__";

export interface SessionInit {
  deps: SdkDeps;
  id: string;
  cwd: string;
  model: string;
  effort?: string;
  /** Claude Code's fast mode; unset leaves Claude Code's own setting. */
  fast?: boolean;
  mcpServers: McpServerEntry[];
  tools: ToolSurface;
  reseeded: boolean;
  /** valet's persona preamble for this session, kept so every child launch appends the same system prompt. */
  preamble: { get(): string | undefined; set(text: string): void };
  cfg(): ClaudeCodeConfig;
  runtime(cfg: ClaudeCodeConfig): ReturnType<typeof claudeRuntime>;
  /** Tool-scope flags, read at each child start so a settings change applies without a restart. */
  flags(): { hideBuiltinTools: boolean; disableClaudeAiConnectors: boolean; strictMcpConfig: boolean };
  mode(): PermissionMode;
  minRateLimitNoticePercent(): number;
  log: Logger;
  blobPath(id: string): string;
  onClose(): void;
}

type Block =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

/** `alwaysLoad` keeps the tools in the prompt from turn one; by default Claude Code defers MCP tools behind ToolSearch. */
export function mcpServerConfig(
  servers: McpServerEntry[],
  alwaysLoad = true,
): NonNullable<Options["mcpServers"]> {
  return Object.fromEntries(
    [...servers]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((s) => [
        s.name,
        {
          type: "http" as const,
          url: s.url,
          ...(s.headers && { headers: s.headers }),
          ...(alwaysLoad && { alwaysLoad }),
        },
      ]),
  );
}

export class ClaudeCodeSession implements AgentSession {
  readonly reseeded: boolean;
  private query?: Query;
  private input?: InputQueue;
  private pending = false;
  private freshThread = false;
  private model: string;
  private effort?: Effort;
  private fast?: boolean;
  private idle?: ReturnType<typeof setTimeout>;
  private lastContext?: number;
  /** The denyTools the running child was started with, checked against its `system/init` tool list. */
  private deny?: string[];
  private gatedInputs = new Map<string, unknown>();
  private active?: {
    push(event: AgentEvent): void;
    asks: Set<(response: AgentInteractionResponse) => void>;
  };

  constructor(private init: SessionInit) {
    this.reseeded = init.reseeded;
    this.model = init.model;
    this.effort = asEffort(init.effort);
    this.fast = init.fast;
  }

  get resumeId(): string {
    return this.init.id;
  }

  private async options(input: InputQueue): Promise<{ prompt: InputQueue; options: Options }> {
    const { id, cwd, deps, log } = this.init;
    const cfg = this.init.cfg();
    const flags = this.init.flags();
    const mode = this.init.mode();
    const { home, env } = this.init.runtime(cfg);
    const resume = await deps.sessionExists(id, cwd, home).catch(() => false);
    const settingSources = cfg.settingSources ?? [];
    const reuseConfig = home && cfg.reuseExistingConfig && !settingSources.includes("user");
    const mcpServers = mcpServerConfig(this.init.mcpServers, !cfg.deferValetTools);
    this.deny = cfg.denyTools;
    const tools = flags.hideBuiltinTools ? [] : cfg.tools;
    const append = [cfg.appendSystemPrompt, this.init.preamble.get()].filter((t) => !!t).join("\n\n");
    const overlay = {
      ...(flags.disableClaudeAiConnectors && { disableClaudeAiConnectors: true }),
      ...(this.fast !== undefined && { fastMode: this.fast }),
    };
    const settings = Object.keys(overlay).length > 0 ? overlay : undefined;
    return {
      prompt: input,
      options: {
        cwd,
        ...(resume ? { resume: id } : { sessionId: id }),
        model: this.model,
        ...(this.effort && { effort: this.effort }),
        // newer models default to omitting thinking text; "summarized" streams the reasoning summary as thinking_delta
        thinking: { type: "adaptive", display: "summarized" },
        includePartialMessages: true,
        settingSources: reuseConfig ? ["user", ...settingSources] : settingSources,
        permissionMode: mode,
        ...(mode === "bypassPermissions" && { allowDangerouslySkipPermissions: true }),
        ...(tools && { tools }),
        ...(cfg.denyTools?.length && { disallowedTools: cfg.denyTools }),
        ...(cfg.toolAliases && Object.keys(cfg.toolAliases).length && { toolAliases: cfg.toolAliases }),
        canUseTool: async (toolName, toolInput, permission) =>
          this.canUseTool(toolName, toolInput, permission),
        onElicitation: async (request, { signal }) => this.elicit(request, signal),
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          ...(append && { append }),
          excludeDynamicSections: true,
          snapshot: true,
        },
        ...(Object.keys(mcpServers).length && { mcpServers }),
        strictMcpConfig: flags.strictMcpConfig,
        ...(settings && { settings }),
        // onFailure "block": a gate that throws or times out must stop the call (the default lets it run)
        hooks: {
          PreToolUse: [{ hooks: [this.preToolUse], onFailure: "block" }],
          PermissionRequest: [{ hooks: [this.permissionRequest], onFailure: "block" }],
        },
        env,
        ...(cfg.pathToClaudeCodeExecutable && { pathToClaudeCodeExecutable: cfg.pathToClaudeCodeExecutable }),
        stderr: (line) => log.debug("claude stderr", { line: line.trimEnd() }),
      },
    };
  }

  /** Answers Claude's permission hook through the same structured interaction as `canUseTool`. */
  private readonly permissionRequest: HookCallback = async (input) => {
    if (
      input.hook_event_name !== "PermissionRequest" ||
      input.tool_name.startsWith(VALET_TOOL_PREFIX) ||
      // A question is answered through the interaction bridge, not allowed or denied.
      input.tool_name === ASK_USER_QUESTION
    )
      return {};
    if (
      typeof input.tool_input !== "object" ||
      input.tool_input === null ||
      Array.isArray(input.tool_input)
    ) {
      return {
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "deny", message: "the tool input was not an object" },
        },
      };
    }
    const decision = await this.decidePermission({
      toolName: input.tool_name,
      input: input.tool_input as Record<string, unknown>,
      suggestions: input.permission_suggestions,
    });
    return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision } };
  };

  /** Runs valet's `tool.call` gate before each built-in tool. Valet's own MCP tools are gated in ToolSurface.call. */
  private readonly preToolUse: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name.startsWith(VALET_TOOL_PREFIX)) return {};
    const verdict = await this.init.tools.authorize(input.tool_name, input.tool_input, {
      callId: input.tool_use_id,
    });
    if ("denied" in verdict) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: verdict.denied,
        },
      };
    }
    const gated = verdict.input as Record<string, unknown>;
    if (input.tool_name === ASK_USER_QUESTION) {
      const answered = await this.answerQuestions(gated, input.tool_use_id);
      if (answered !== undefined) {
        this.gatedInputs.set(input.tool_use_id, answered);
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
            updatedInput: answered,
          },
        };
      }
    }
    if (JSON.stringify(verdict.input) === JSON.stringify(input.tool_input)) return {};
    if (typeof verdict.input !== "object" || verdict.input === null || Array.isArray(verdict.input)) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "a policy hook rewrote the input to a non-object",
        },
      };
    }
    this.gatedInputs.set(input.tool_use_id, verdict.input);
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: verdict.input as Record<string, unknown>,
      },
    };
  };

  private ask(request: AgentInteractionRequest): Promise<AgentInteractionResponse> {
    const active = this.active;
    const denied: AgentInteractionResponse = { type: "option", optionId: "deny" };
    if (!active) return Promise.resolve(denied);
    return new Promise<AgentInteractionResponse>((resolve) => {
      const respond = (response: AgentInteractionResponse) => {
        if (!active.asks.delete(respond)) return;
        resolve(response);
      };
      active.asks.add(respond);
      active.push({ type: "interaction", request, respond });
    });
  }

  private async decidePermission(permission: {
    toolName: string;
    input: Record<string, unknown>;
    toolUseID?: string;
    suggestions?: import("@anthropic-ai/claude-agent-sdk").PermissionUpdate[];
    blockedPath?: string;
    mcpServer?: { name: string; source: string };
    decisionReason?: string;
    title?: string;
    displayName?: string;
    description?: string;
    defaultToNo?: boolean;
    suppressAlwaysAllowRule?: boolean;
    agentID?: string;
  }): Promise<import("@anthropic-ai/claude-agent-sdk").PermissionResult> {
    const title = permission.title ?? permission.displayName ?? `Use ${permission.toolName}`;
    const canPersist =
      permission.suggestions !== undefined &&
      permission.suggestions.length > 0 &&
      permission.suppressAlwaysAllowRule !== true;
    const response = await this.ask({
      kind: "permission",
      title,
      summary: permission.description ?? permission.decisionReason ?? title,
      ...(permission.toolUseID ? { callId: permission.toolUseID } : {}),
      detail: {
        toolName: permission.toolName,
        input: permission.input,
        decisionReason: permission.decisionReason,
        blockedPath: permission.blockedPath,
        mcpServer: permission.mcpServer,
        agentID: permission.agentID,
        defaultToNo: permission.defaultToNo,
      },
      options: [
        { id: "allow", label: "Allow once", tone: "allow", persistence: "once" },
        ...(canPersist
          ? [
              {
                id: "allow_always",
                label: "Allow for this session",
                tone: "allow" as const,
                persistence: "session" as const,
              },
            ]
          : []),
        { id: "deny", label: "Deny", tone: "deny", persistence: "once" },
      ],
    });
    if (
      response.type === "option" &&
      (response.optionId === "allow" || response.optionId === "allow_always")
    ) {
      const always = response.optionId === "allow_always";
      return {
        behavior: "allow",
        updatedInput: permission.input,
        ...(permission.toolUseID ? { toolUseID: permission.toolUseID } : {}),
        ...(always && permission.suggestions ? { updatedPermissions: permission.suggestions } : {}),
        decisionClassification: always ? "user_permanent" : "user_temporary",
      };
    }
    return {
      behavior: "deny",
      message: "Denied by the user",
      ...(permission.toolUseID ? { toolUseID: permission.toolUseID } : {}),
      decisionClassification: "user_reject",
    };
  }

  private async canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    permission: {
      signal: AbortSignal;
      suggestions?: import("@anthropic-ai/claude-agent-sdk").PermissionUpdate[];
      blockedPath?: string;
      mcpServer?: { name: string; source: string };
      decisionReason?: string;
      title?: string;
      displayName?: string;
      description?: string;
      defaultToNo?: boolean;
      suppressAlwaysAllowRule?: boolean;
      toolUseID: string;
      agentID?: string;
    },
  ): Promise<import("@anthropic-ai/claude-agent-sdk").PermissionResult> {
    const updatedInput = (this.gatedInputs.get(permission.toolUseID) ?? input) as Record<string, unknown>;
    if (toolName === ASK_USER_QUESTION) {
      const answered = await this.answerQuestions(updatedInput, permission.toolUseID);
      if (answered !== undefined)
        return { behavior: "allow", updatedInput: answered, toolUseID: permission.toolUseID };
    }
    return this.decidePermission({ ...permission, toolName, input: updatedInput });
  }

  /**
   * An AskUserQuestion call as one interaction per question, answered into `answers` keyed by question text.
   * Input that already carries answers (or no questions) passes through unchanged; undefined means there is
   * no turn to ask in and the caller falls back to the permission flow.
   */
  private async answerQuestions(
    input: Record<string, unknown>,
    callId: string,
  ): Promise<Record<string, unknown> | undefined> {
    if ("answers" in input) return input;
    const requests = questionsOf(input);
    if (requests === undefined || !this.active) return undefined;
    const pending = requests.map((request) => ({
      request,
      response: this.ask({ ...request, callId }),
    }));
    const answers: Record<string, string> = {};
    for (const { request, response } of pending) {
      const answer = answerOf(await response);
      if (answer !== undefined) answers[request.title] = answer;
    }
    return { ...input, answers };
  }

  private async elicit(
    request: import("@anthropic-ai/claude-agent-sdk").ElicitationRequest,
    _signal: AbortSignal,
  ): Promise<import("@anthropic-ai/claude-agent-sdk").ElicitationResult> {
    const title = request.title ?? request.message;
    const response = await this.ask({
      kind: "input",
      title,
      summary: request.description ?? request.message,
      detail: request,
      ...(request.requestedSchema ? { inputSchema: request.requestedSchema } : {}),
      options: [{ id: "deny", label: "Decline", tone: "deny" }],
    });
    if (response.type === "values") return { action: "accept", content: response.values as never };
    if (response.type === "text") return { action: "accept", content: { text: response.text } };
    return { action: "decline" };
  }

  private async ensure(): Promise<Query> {
    if (this.query) return this.query;
    const input = new InputQueue();
    const params = await this.options(input);
    this.freshThread ||= params.options.resume === undefined;
    this.input = input;
    this.query = this.init.deps.query(params);
    return this.query;
  }

  private drop(): void {
    clearTimeout(this.idle);
    this.input?.close();
    try {
      this.query?.close();
    } catch {}
    this.query = undefined;
    this.input = undefined;
    this.pending = false;
  }

  private armIdle(): void {
    clearTimeout(this.idle);
    const ms = this.init.cfg().idleCloseMs ?? 15 * 60_000;
    if (!ms || !this.query) return;
    this.idle = setTimeout(() => {
      this.init.log.info("closing idle claude code child; the next prompt resumes it", {
        session: this.init.id,
      });
      this.drop();
    }, ms);
    this.idle.unref?.();
  }

  /**
   * Claude Code 2.1.323 sends MCP tools inline once a child has made its first request, and a compaction drops that
   * declaration without re-sending it, so later turns in the same child reach the model with no valet tools. A fresh
   * child resumes the session and declares them again.
   */
  private restartAfterCompaction(): void {
    this.init.log.info("closing claude code child after compaction; the next prompt resumes it", {
      session: this.init.id,
    });
    this.drop();
  }

  async setModel(model: string, options: ModelOptions): Promise<void> {
    const effort = asEffort(options.effort);
    const modelChanged = model !== this.model;
    const flags = {
      ...(effort !== this.effort && { effortLevel: effort ?? null }),
      ...(options.fast !== this.fast && { fastMode: options.fast ?? null }),
    };
    this.model = model;
    this.effort = effort;
    this.fast = options.fast;
    if (!this.query) return;
    if (modelChanged) await this.query.setModel(model);
    if (Object.keys(flags).length > 0) await this.query.applyFlagSettings(flags);
  }

  async close(): Promise<void> {
    this.drop();
    this.init.onClose();
  }

  private async contentBlock(c: ModelContent): Promise<Block | undefined> {
    if (c.type === "text") return { type: "text", text: c.text };
    if (c.type !== "image") return undefined;
    const bytes = await Bun.file(this.init.blobPath(c.blobId)).bytes();
    return {
      type: "image",
      source: { type: "base64", media_type: c.mime, data: Buffer.from(bytes).toString("base64") },
    };
  }

  private async blocks(content: ModelContent[]): Promise<Block[]> {
    const blocks = await Promise.all(content.map((c) => this.contentBlock(c)));
    return blocks.filter((b): b is Block => b !== undefined);
  }

  /** An abandoned turn leaves its messages in the Query; consume them so they don't bleed into the next turn. */
  private async settle(q: Query): Promise<void> {
    if (!this.pending) return;
    await q.interrupt().catch(() => undefined);
    while (this.pending) {
      const r = await q.next();
      if (r.done) return this.drop();
      if (r.value.type === "result") this.pending = false;
    }
  }

  async *prompt(
    input: Parameters<AgentSession["prompt"]>[0],
    signal: AbortSignal,
  ): AsyncIterable<AgentEvent> {
    // The preamble arrives with a session's first prompt, before its child starts, so it lands in the system prompt.
    if (input.preamble) this.init.preamble.set(input.preamble);
    let content: Block[];
    try {
      content = await this.blocks(input.content);
    } catch (e) {
      this.drop();
      yield { type: "finish", reason: "error", error: (e as Error).message };
      return;
    }
    yield* this.turn(content, signal, input);
  }

  /** `/compact` runs as a turn; Claude Code reports the compaction in that turn's stream. */
  compact(instructions: string | undefined, signal: AbortSignal): AsyncIterable<AgentEvent> {
    const text = instructions ? `/compact ${instructions}` : "/compact";
    return this.turn([{ type: "text", text }], signal);
  }

  private async *turn(
    content: Block[],
    signal: AbortSignal,
    prompt?: Parameters<AgentSession["prompt"]>[0],
  ): AsyncIterable<AgentEvent> {
    clearTimeout(this.idle);
    let q: Query;
    try {
      q = await this.ensure();
      await this.settle(q);
      q = await this.ensure();
      if (this.freshThread && prompt?.reseed) content = await this.blocks(await prompt.reseed());
    } catch (e) {
      this.drop();
      yield { type: "finish", reason: "error", error: (e as Error).message };
      return;
    }
    const state = newTurnState(this.init.log, this.lastContext, this.init.minRateLimitNoticePercent());
    let compacted = false;
    const message = {
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
    } as SDKUserMessage;
    const interrupt = () => void q.interrupt().catch(() => undefined);
    signal.addEventListener("abort", interrupt);
    const local: AgentEvent[] = [];
    let wake: (() => void) | undefined;
    let notified = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const push = (event: AgentEvent) => {
      local.push(event);
      wake?.();
    };
    const asks = new Set<(response: AgentInteractionResponse) => void>();
    this.active = { push, asks };
    this.pending = true;
    this.input?.push(message);
    if (prompt) this.freshThread = false;
    if (signal.aborted) interrupt();
    let nextSdk: Promise<IteratorResult<SDKMessage, void>> | undefined;
    try {
      for (;;) {
        if (local.length > 0) {
          yield local.shift() as AgentEvent;
          continue;
        }
        nextSdk ??= q.next();
        const raced = await Promise.race([
          nextSdk.then((next) => ({ kind: "sdk" as const, next })),
          notified.then(() => ({ kind: "local" as const })),
        ]);
        if (raced.kind === "local") {
          notified = new Promise<void>((resolve) => {
            wake = resolve;
          });
          continue;
        }
        nextSdk = undefined;
        const next = raced.next;
        if (next.done) {
          this.drop();
          yield { type: "finish", reason: "error", error: "claude code exited" };
          return;
        }
        const m = next.value;
        if (m.type === "system" && m.subtype === "init") {
          const leaked = leakedTools(m.tools, this.deny);
          if (leaked.length) {
            const error = `denied tools are still available: ${leaked.join(", ")}`;
            this.init.log.error("claude code ignored denyTools, closing the child", {
              session: this.init.id,
              leaked,
            });
            this.drop();
            yield { type: "finish", reason: "error", error };
            return;
          }
        }
        if (m.type === "result") {
          this.pending = false;
          this.lastContext = state.contextTokens;
          this.init.log.info("claude code turn", {
            session: this.init.id,
            model: this.model,
            cache: cacheStats(m.usage),
          });
          yield* mapResult(m, state, signal.aborted);
          if (compacted) this.restartAfterCompaction();
          return;
        }
        if (m.type === "system" && m.subtype === "compact_boundary") compacted = true;
        yield* mapMessage(m, state, () => signal.aborted);
      }
    } catch (e) {
      this.drop();
      yield { type: "finish", reason: "error", error: (e as Error).message };
    } finally {
      signal.removeEventListener("abort", interrupt);
      if (this.active?.asks === asks) this.active = undefined;
      for (const respond of asks) respond({ type: "option", optionId: "deny" });
      asks.clear();
      this.gatedInputs.clear();
      this.armIdle();
    }
  }
}
