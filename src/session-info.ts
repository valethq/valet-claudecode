import { getSessionInfo } from "@anthropic-ai/claude-agent-sdk";

const [id, dir] = process.argv.slice(2);
if (!id || !dir) throw new Error("expected a Claude Code session ID and directory");
process.exit((await getSessionInfo(id, { dir })) ? 0 : 1);
