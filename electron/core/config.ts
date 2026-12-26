import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isPlainRecord, safeJsonParse } from '../../shared/protocol';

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

/**
 * Atomically writes a UTF-8 file via a unique sibling temp file and rename.
 * Retries transient EPERM/EBUSY rename errors (common on Windows under AV/indexers)
 * and removes the temp file if rename still fails.
 */
export function atomicWriteFileSync(targetPath: string, contents: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const temporaryPath = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temporaryPath, contents, { encoding: 'utf8', mode: 0o600 });
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      renameSync(temporaryPath, targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const retryable = code === 'EPERM' || code === 'EBUSY';
      if (!retryable || attempt === maxAttempts) {
        try {
          unlinkSync(temporaryPath);
        } catch {
          // Best-effort temp cleanup.
        }
        throw error;
      }
    }
  }
}

export function loadOrCreateConfig(paths: RuntimePaths): RuntimeConfig {
  if (existsSync(paths.configPath)) {
    try {
      const parsedResult = safeJsonParse(readFileSync(paths.configPath, 'utf8'));
      if (parsedResult.ok && isPlainRecord(parsedResult.value)) {
        const parsed = parsedResult.value as Partial<RuntimeConfig>;
        if (typeof parsed.token === 'string' && parsed.token.length >= 32) {
          return {
            version: 1,
            port: Number.isInteger(parsed.port) && Number(parsed.port) > 0 && Number(parsed.port) < 65536
              ? Number(parsed.port)
              : 47831,
            token: parsed.token,
          };
        }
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
  atomicWriteFileSync(paths.configPath, JSON.stringify(config, null, 2));
  return config;
}
