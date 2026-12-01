import { fileURLToPath } from "node:url";
import { getSessionInfo, query } from "@anthropic-ai/claude-agent-sdk";

export interface SdkDeps {
  query: typeof query;
  sessionExists(id: string, dir: string, home?: string): Promise<boolean>;
}

export const realSdk: SdkDeps = {
  query,
  async sessionExists(id, dir, home) {
    if (!home) return Boolean(await getSessionInfo(id, { dir }));
    // The SDK lookup uses process.env, so run it with the child's home without changing Valet's environment.
    const script = fileURLToPath(new URL("./session-info.ts", import.meta.url));
    const child = Bun.spawn([process.execPath, script, id, dir], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: home },
      stdout: "ignore",
      stderr: "ignore",
    });
    return (await child.exited) === 0;
  },
};
