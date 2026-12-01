import { constants, copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ClaudeCodeConfig } from "./config";
import { userSettingsPath } from "./settingsEnv";

export function prepareHome(cfg: ClaudeCodeConfig, data: string): string {
  const home = join(data, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (cfg.reuseExistingConfig) {
    try {
      copyFileSync(userSettingsPath(), join(home, "settings.json"), constants.COPYFILE_EXCL);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EEXIST") throw error;
    }
  }
  return home;
}
