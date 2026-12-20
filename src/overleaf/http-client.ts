import type { OverleafConfig } from '../config.js';
import { OverleafMcpError, maskSecrets } from '../errors.js';

export interface ProjectSummary {
  id: string;
  name: string;
  accessLevel: string;
}

export interface CompileOutputFile {
  path: string;
  url: string;
  type: string;
  build?: string;
}

export interface CompileResult {
  status: string;
  outputFiles: CompileOutputFile[];
  logText?: string;
}

function extractCsrfToken(html: string): string | undefined {
  const metaMatch =
    html.match(/<meta\b[^>]*\bname=["']ol-csrfToken["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/i) ??
    html.match(/<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bname=["']ol-csrfToken["'][^>]*>/i);
  if (metaMatch?.[1]) return metaMatch[1];

  const inputMatch =
    html.match(/<input\b[^>]*\bname=["']_csrf["'][^>]*\bvalue=["']([^"']+)["'][^>]*>/i) ??
    html.match(/<input\b[^>]*\bvalue=["']([^"']+)["'][^>]*\bname=["']_csrf["'][^>]*>/i);
  return inputMatch?.[1];
}

function applySetCookies(jar: Map<string, string>, headers: Headers): void {
  const rawSetCookies =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : headers.get('set-cookie')
        ? [headers.get('set-cookie') as string]
        : [];

  for (const raw of rawSetCookies) {
    const pair = raw.split(';', 1)[0]?.trim();
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (value === '') {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}

function formatCookieMap(jar: Map<string, string>): string {
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

/**
 * Authenticated HTTP client for Overleaf Community Edition web endpoints.
 */
export class OverleafHttpClient {
  private readonly config: OverleafConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly cookies = new Map<string, string>();
  private csrfToken: string | undefined;
  private authenticated = false;
  private loginPromise: Promise<void> | undefined;

  constructor(config: OverleafConfig, fetchImpl: typeof fetch = fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  private secretsList(): string[] {
    const secrets = [this.config.password];
    if (this.csrfToken) secrets.push(this.csrfToken);
    for (const val of this.cookies.values()) {
      if (val) secrets.push(val);
    }
    return secrets;
  }

  private redact(text: string): string {
    return maskSecrets(text, this.secretsList());
  }

  getCookieHeader(): string {
    return formatCookieMap(this.cookies);
  }

  invalidateSession(): void {
    this.authenticated = false;
    this.csrfToken = undefined;
    this.cookies.clear();
  }

  async ensureAuthenticated(): Promise<void> {
    if (this.authenticated && this.cookies.size > 0) return;
    if (!this.loginPromise) {
      this.loginPromise = this.performLogin().finally(() => {
        this.loginPromise = undefined;
      });
    }
    await this.loginPromise;
  }

  private async reauthenticate(failedCookieHeader: string): Promise<void> {
    if (this.loginPromise) {
      await this.loginPromise;
      return;
    }
    // Another request may already have rotated the session after we sent ours.
    if (this.authenticated && this.getCookieHeader() !== failedCookieHeader) {
      return;
    }
    this.invalidateSession();
    await this.ensureAuthenticated();
  }

  private async performLogin(): Promise<void> {
    const stagedCookies = new Map<string, string>();

    const loginPageRes = await this.fetchImpl(`${this.config.url}/login`, {
      method: 'GET',
      redirect: 'manual',
    });
    applySetCookies(stagedCookies, loginPageRes.headers);
    const loginHtml = await loginPageRes.text();
    const loginCsrf = extractCsrfToken(loginHtml);
    if (!loginCsrf) {
      throw new OverleafMcpError(
        `Failed to extract CSRF token from ${this.config.url}/login (status ${loginPageRes.status})`,
        'AUTH_ERROR'
      );
    }

    const cookieStr = formatCookieMap(stagedCookies);
    const loginRes = await this.fetchImpl(`${this.config.url}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/html',
        'x-csrf-token': loginCsrf,
        ...(cookieStr ? { cookie: cookieStr } : {}),
      },
      body: JSON.stringify({
        _csrf: loginCsrf,
        email: this.config.email,
        password: this.config.password,
      }),
    });
    applySetCookies(stagedCookies, loginRes.headers);

    if (loginRes.status >= 300 && loginRes.status < 400) {
      const location = loginRes.headers.get('location') ?? '';
      if (location.includes('/login')) {
        throw new OverleafMcpError(
          'Overleaf login rejected credentials (redirected back to /login).',
          'AUTH_ERROR'
        );
      }
    } else if (!loginRes.ok) {
      const body = maskSecrets(await loginRes.text(), [
        this.config.password,
        loginCsrf,
        ...stagedCookies.values(),
      ]);
      throw new OverleafMcpError(
        `Overleaf login failed with HTTP ${loginRes.status}: ${body}`,
        'AUTH_ERROR'
      );
    } else {
      const text = await loginRes.text();
      if (text.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(text) as { redir?: string; message?: { text?: string } | string };
          if (!parsed.redir && parsed.message) {
            const msg = typeof parsed.message === 'string' ? parsed.message : parsed.message.text ?? 'Login failed';
            throw new OverleafMcpError(
              `Overleaf login failed: ${maskSecrets(msg, [this.config.password, loginCsrf, ...stagedCookies.values()])}`,
              'AUTH_ERROR'
            );
          }
        } catch (err) {
          if (err instanceof OverleafMcpError) throw err;
        }
      }
    }

    const authedCookieStr = formatCookieMap(stagedCookies);
    const projectPageRes = await this.fetchImpl(`${this.config.url}/project`, {
      method: 'GET',
      redirect: 'manual',
      headers: authedCookieStr ? { cookie: authedCookieStr } : {},
    });
    applySetCookies(stagedCookies, projectPageRes.headers);

    if (!projectPageRes.ok) {
      const location = projectPageRes.headers.get('location') ?? '';
      throw new OverleafMcpError(
        `Overleaf session was not established after login (status ${projectPageRes.status}${location ? `, location ${location}` : ''}).`,
        'AUTH_ERROR'
      );
    }

    const projectHtml = await projectPageRes.text();
    const nextCsrf = extractCsrfToken(projectHtml) ?? loginCsrf;

    this.cookies.clear();
    for (const [k, v] of stagedCookies) {
      this.cookies.set(k, v);
    }
    this.csrfToken = nextCsrf;
    this.authenticated = true;
  }

  private async request(
    path: string,
    init: RequestInit = {},
    allowRetry = true
  ): Promise<Response> {
    await this.ensureAuthenticated();

    const url = path.startsWith('http://') || path.startsWith('https://')
      ? path
      : `${this.config.url}${path.startsWith('/') ? path : `/${path}`}`;

    const method = (init.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    const sentCookieHeader = this.getCookieHeader();
    if (sentCookieHeader) headers.set('cookie', sentCookieHeader);
    if (method !== 'GET' && method !== 'HEAD' && this.csrfToken && !headers.has('x-csrf-token')) {
      headers.set('x-csrf-token', this.csrfToken);
    }

    const res = await this.fetchImpl(url, {
      ...init,
      method,
      headers,
      redirect: 'manual',
    });
    applySetCookies(this.cookies, res.headers);

    const location = res.headers.get('location') ?? '';
    const isAuthRedirect = res.status >= 300 && res.status < 400 && location.includes('/login');
    if ((res.status === 401 || res.status === 403 || isAuthRedirect) && allowRetry) {
      await this.reauthenticate(sentCookieHeader);
      return this.request(path, init, false);
    }

    if (!res.ok) {
      const body = this.redact(await res.text());
      throw new OverleafMcpError(
        `Overleaf HTTP ${method} ${path} failed (${res.status}): ${body}`,
        res.status === 401 || res.status === 403 ? 'AUTH_ERROR' : 'HTTP_ERROR'
      );
    }

    return res;
  }

  async listProjects(): Promise<ProjectSummary[]> {
    const res = await this.request('/user/projects', {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
    const data = (await res.json()) as {
      projects?: Array<{ _id?: string; id?: string; name: string; accessLevel?: string }>;
    };
    return (data.projects ?? []).map((p) => ({
      id: p._id ?? p.id ?? '',
      name: p.name,
      accessLevel: p.accessLevel ?? 'unknown',
    }));
  }

  async createProject(name: string): Promise<{ projectId: string }> {
    const res = await this.request('/project/new', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ projectName: name, template: 'blank' }),
    });
    return this.readNewProjectId(res);
  }

  async importProjectZip(archive: Blob, name: string): Promise<{ projectId: string }> {
    const filename = `${name}.zip`;
    const body = new FormData();
    body.set('name', filename);
    body.set('type', archive.type);
    body.set('qqfile', archive, filename);
    const res = await this.request('/project/new/upload', {
      method: 'POST',
      headers: { accept: 'application/json' },
      body,
    });
    return this.readNewProjectId(res);
  }

  async uploadFile(
    projectId: string,
    folderId: string,
    name: string,
    file: Blob
  ): Promise<{ _id: string }> {
    const body = new FormData();
    body.set('name', name);
    body.set('type', file.type || 'application/octet-stream');
    body.set('qqfile', file, name);

    const query = new URLSearchParams({ folder_id: folderId });
    const res = await this.request(
      `/Project/${encodeURIComponent(projectId)}/upload?${query}`,
      {
        method: 'POST',
        headers: { accept: 'application/json' },
        body,
      }
    );
    const data = (await res.json()) as {
      success?: boolean;
      entity_id?: unknown;
    };
    if (data.success !== true || typeof data.entity_id !== 'string' || !data.entity_id) {
      throw new OverleafMcpError(
        'Overleaf did not confirm the file upload. Check the project before retrying.',
        'HTTP_ERROR'
      );
    }
    return { _id: data.entity_id };
  }

  private async readNewProjectId(res: Response): Promise<{ projectId: string }> {
    const data = (await res.json().catch(() => null)) as
      | { project_id?: unknown; success?: boolean }
      | null;
    if (data?.success === false || typeof data?.project_id !== 'string' || !data.project_id.trim()) {
      throw new OverleafMcpError(
        'Overleaf did not return a new project ID. Check list_projects before retrying.',
        'HTTP_ERROR'
      );
    }
    return { projectId: data.project_id };
  }

  async createFolder(
    projectId: string,
    name: string,
    parentFolderId: string
  ): Promise<{ _id: string; name: string }> {
    const res = await this.request(`/project/${encodeURIComponent(projectId)}/folder`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        name,
        parent_folder_id: parentFolderId,
      }),
    });
    return (await res.json()) as { _id: string; name: string };
  }

  async createDoc(
    projectId: string,
    name: string,
    parentFolderId: string
  ): Promise<{ _id: string; name: string }> {
    const res = await this.request(`/project/${encodeURIComponent(projectId)}/doc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        name,
        parent_folder_id: parentFolderId,
      }),
    });
    return (await res.json()) as { _id: string; name: string };
  }

  async setProjectSettings(
    projectId: string,
    settings: { compiler?: string; rootDocId?: string }
  ): Promise<void> {
    await this.request(`/project/${encodeURIComponent(projectId)}/settings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(settings),
    });
  }

  async renameEntity(
    projectId: string,
    entityType: 'doc' | 'file' | 'folder',
    entityId: string,
    name: string
  ): Promise<void> {
    await this.request(
      `/project/${encodeURIComponent(projectId)}/${entityType}/${encodeURIComponent(entityId)}/rename`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ name, source: 'overleaf-ce-mcp' }),
      }
    );
  }

  async deleteEntity(
    projectId: string,
    entityType: 'doc' | 'file' | 'folder',
    entityId: string
  ): Promise<void> {
    await this.request(
      `/project/${encodeURIComponent(projectId)}/${entityType}/${encodeURIComponent(entityId)}`,
      { method: 'DELETE', headers: { accept: 'application/json' } }
    );
  }

  async renameProject(projectId: string, name: string): Promise<void> {
    await this.request(`/project/${encodeURIComponent(projectId)}/rename`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ newProjectName: name }),
    });
  }

  async trashProject(projectId: string): Promise<void> {
    await this.request(`/project/${encodeURIComponent(projectId)}/trash`, {
      method: 'POST',
      headers: { accept: 'application/json' },
    });
  }

  async deleteProject(projectId: string): Promise<void> {
    await this.request(`/Project/${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
      headers: { accept: 'application/json' },
    });
  }

  async compileProject(
    projectId: string,
    options?: { rootDocId?: string; rootResourcePath?: string }
  ): Promise<CompileResult> {
    const body: Record<string, unknown> = { draft: false };
    if (options?.rootDocId) {
      body.rootDoc_id = options.rootDocId;
    }
    if (options?.rootResourcePath) {
      body.rootResourcePath = options.rootResourcePath.replace(/^\//, '');
    }

    const res = await this.request(`/project/${encodeURIComponent(projectId)}/compile`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
    });

    const data = (await res.json()) as {
      status?: string;
      outputFiles?: CompileOutputFile[];
    };
    const outputFiles = data.outputFiles ?? [];
    const logFile = outputFiles.find(
      (f) => f.type === 'log' || f.path.endsWith('.log')
    );

    let logText: string | undefined;
    if (logFile?.url) {
      try {
        const logRes = await this.request(logFile.url, { method: 'GET' });
        logText = await logRes.text();
      } catch {
        logText = undefined;
      }
    }

    return {
      status: data.status ?? 'unknown',
      outputFiles,
      logText,
    };
  }

  async downloadCompileOutput(url: string): Promise<Uint8Array> {
    const res = await this.request(url, {
      method: 'GET',
      headers: { accept: 'application/pdf, application/octet-stream' },
    });
    return new Uint8Array(await res.arrayBuffer());
  }
}
