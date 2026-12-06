import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

export interface RuntimeConfig {
  version: 1;
  port: number;
  token: string;
}

export interface RuntimePaths {
  userDataPath: string;
  configPath: string;
  sessionsPath: string;
}

export function getRuntimePaths(userDataPath: string): RuntimePaths {
  return {
    userDataPath,
    configPath: join(userDataPath, 'config.json'),
    sessionsPath: join(userDataPath, 'sessions.json'),
  };
}

export function loadOrCreateConfig(paths: RuntimePaths): RuntimeConfig {
  if (existsSync(paths.configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(paths.configPath, 'utf8')) as Partial<RuntimeConfig>;
      if (typeof parsed.token === 'string' && parsed.token.length >= 32) {
        return {
          version: 1,
          port: Number.isInteger(parsed.port) && Number(parsed.port) > 0 && Number(parsed.port) < 65536
            ? Number(parsed.port)
            : 47831,
          token: parsed.token,
        };
      }
    } catch {
      // Replace only an unreadable or incomplete local config.
    }
  }

  const config: RuntimeConfig = {
    version: 1,
    port: 47831,
    token: randomBytes(24).toString('hex'),
  };
  mkdirSync(dirname(paths.configPath), { recursive: true });
  const temporaryPath = `${paths.configPath}.tmp`;
  writeFileSync(temporaryPath, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(temporaryPath, paths.configPath);
  return config;
}
