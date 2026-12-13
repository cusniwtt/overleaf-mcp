import { readFile } from 'node:fs/promises';
import { OverleafMcpError } from './errors.js';

export interface OverleafConfig {
  url: string;
  email: string;
  password: string;
  defaultProject?: string;
  importDir?: string;
  passwordFile?: string;
}

const DEFAULT_OVERLEAF_URL = 'http://localhost:12980';

/**
 * Loads Overleaf CE connection configuration from environment variables.
 */
export async function loadConfig(env: NodeJS.ProcessEnv = process.env): Promise<OverleafConfig> {
  const rawUrl = env.OVERLEAF_URL?.trim() || DEFAULT_OVERLEAF_URL;
  const url = rawUrl.replace(/\/+$/, '');

  const email = env.OVERLEAF_EMAIL?.trim();
  if (!email) {
    throw new OverleafMcpError(
      'Missing OVERLEAF_EMAIL environment variable.',
      'CONFIG_ERROR'
    );
  }

  let password = env.OVERLEAF_PASSWORD?.trim();
  const passwordFile = env.OVERLEAF_PASSWORD_FILE?.trim() || undefined;
  if (!password && passwordFile) {
    const filePath = passwordFile;
    try {
      password = (await readFile(filePath, 'utf8')).trim();
    } catch (err) {
      throw new OverleafMcpError(
        `Failed to read OVERLEAF_PASSWORD_FILE (${filePath}): ${(err as Error).message}`,
        'CONFIG_ERROR'
      );
    }
  }

  if (!password) {
    throw new OverleafMcpError(
      'Missing OVERLEAF_PASSWORD or OVERLEAF_PASSWORD_FILE environment variable.',
      'CONFIG_ERROR'
    );
  }

  const defaultProject = env.OVERLEAF_DEFAULT_PROJECT?.trim() || undefined;
  const importDir = env.OVERLEAF_IMPORT_DIR?.trim() || undefined;

  return { url, email, password, defaultProject, importDir, passwordFile };
}
