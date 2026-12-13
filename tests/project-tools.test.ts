import { mkdtemp, mkdir, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { OverleafHttpClient } from '../src/overleaf/http-client.js';
import { OverleafService } from '../src/overleaf/service.js';
import { createMcpServer } from '../src/server.js';

const baseUrl = 'http://overleaf.test';
// End of central directory record for an empty ZIP; the mock checks the raw upload.
const zip = Buffer.from('504b0506000000000000000000000000000000000000', 'hex');
const projectId = '662f14117e37d48736cae473';

let fixture: string;
let importDir: string;

beforeEach(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'overleaf-import-'));
  importDir = join(fixture, 'allowed');
  await mkdir(importDir);
  await writeFile(join(importDir, 'draft.ZIP'), zip);
});

afterEach(async () => {
  await rm(fixture, { recursive: true, force: true });
});

async function withClient(
  run: (client: Client, fetchMock: ReturnType<typeof vi.fn<typeof fetch>>) => Promise<void>,
  options: { importDir?: string; result?: Response } = {}
) {
  const config = await loadConfig({
    OVERLEAF_URL: baseUrl,
    OVERLEAF_EMAIL: 'writer@example.test',
    OVERLEAF_PASSWORD: 'test-password',
    OVERLEAF_DEFAULT_PROJECT: 'AST02.04',
    OVERLEAF_IMPORT_DIR: options.importDir,
  });
  const owner = { first_name: 'Test', last_name: 'Writer', email: config.email, _id: 'owner' };
  const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
    switch (`${init?.method} ${url}`) {
      case `GET ${baseUrl}/login`:
        return new Response('<meta name="ol-csrfToken" content="login-csrf">', {
          headers: { 'set-cookie': 'session=initial' },
        });
      case `POST ${baseUrl}/login`:
        return Response.json({ redir: '/project' }, { headers: { 'set-cookie': 'session=active' } });
      case `GET ${baseUrl}/project`:
        return new Response('<meta name="ol-csrfToken" content="active-csrf">');
      case `POST ${baseUrl}/project/new`:
        return options.result ?? Response.json({ project_id: projectId, owner_ref: owner._id, owner });
      case `POST ${baseUrl}/project/new/upload`:
        return options.result ?? Response.json({ project_id: projectId, success: true });
      default:
        throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }
  });
  const service = new OverleafService(new OverleafHttpClient(config, fetchMock), {} as never, config);
  const server = createMcpServer(service);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await run(client, fetchMock);
  } finally {
    await client.close();
    await server.close();
  }
}

describe('new project tools', () => {
  it('creates a blank project by name and returns the new ID', async () => {
    await withClient(async (client, fetchMock) => {
      const result = await client.callTool({
        name: 'create_project',
        arguments: { name: '  CourseWhisper PS4 — User Evaluation  ' },
      });
      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: JSON.stringify({ projectId }, null, 2) }]);
      const [url, init] = fetchMock.mock.lastCall!;
      expect(url).toBe(`${baseUrl}/project/new`);
      expect(new Headers(init?.headers).get('x-csrf-token')).toBe('active-csrf');
      expect(new Headers(init?.headers).get('cookie')).toBe('session=active');
      expect(JSON.parse(String(init?.body))).toEqual({
        projectName: 'CourseWhisper PS4 — User Evaluation',
        template: 'blank',
      });
    });
  });

  it('rejects a blank project name without contacting Overleaf', async () => {
    await withClient(async (client, fetchMock) => {
      expect((await client.callTool({
        name: 'create_project', arguments: { name: '   ' },
      })).content).toEqual([expect.objectContaining({ text: expect.stringContaining('at least 1') })]);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it.each([
    [{ zipPath: 'draft.ZIP' }, 'draft.zip'],
    [{ zipPath: 'draft.ZIP', name: 'Evaluation' }, 'Evaluation.zip'],
  ])('uploads %j as a standalone project', async (args, expectedName) => {
    await withClient(async (client, fetchMock) => {
      const result = await client.callTool({ name: 'import_project_zip', arguments: args });
      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: JSON.stringify({ projectId }, null, 2) }]);
      const [url, init] = fetchMock.mock.lastCall!;
      expect(url).toBe(`${baseUrl}/project/new/upload`);
      const headers = new Headers(init?.headers);
      expect(headers.get('x-csrf-token')).toBe('active-csrf');
      expect(headers.has('content-type')).toBe(false);
      const form = init?.body as FormData;
      expect(form.get('name')).toBe(expectedName);
      expect(form.get('type')).toBe('application/zip');
      const file = form.get('qqfile') as File;
      expect(file.name).toBe(expectedName);
      expect(Buffer.from(await file.arrayBuffer())).toEqual(zip);
    }, { importDir });
  });

  it('imports an absolute ZIP without OVERLEAF_IMPORT_DIR', async () => {
    const zipPath = join(fixture, 'standalone.zip');
    await writeFile(zipPath, zip);

    await withClient(async (client, fetchMock) => {
      const result = await client.callTool({
        name: 'import_project_zip',
        arguments: { zipPath },
      });
      expect(result.isError).not.toBe(true);
      expect(fetchMock.mock.calls.some(([url]) => url === `${baseUrl}/project/new/upload`)).toBe(true);
    });
  });

  it.each(['disabled', 'outside', 'symlink', 'directory', 'oversize'] as const)(
    'does not upload when the ZIP is %s',
    async (kind) => {
      const outside = join(fixture, 'outside.zip');
      await writeFile(outside, zip);
      await symlink(outside, join(importDir, 'link.zip'));
      await mkdir(join(importDir, 'folder.zip'));
      const zipPath = {
        disabled: 'draft.ZIP',
        outside: '../outside.zip',
        symlink: 'link.zip',
        directory: 'folder.zip',
        oversize: 'big.zip',
      }[kind];
      if (kind === 'oversize') {
        const bigFile = join(importDir, zipPath);
        await writeFile(bigFile, zip);
        await truncate(bigFile, 50 * 1024 * 1024 + 1);
      }
      await withClient(async (client, fetchMock) => {
        const result = await client.callTool({ name: 'import_project_zip', arguments: { zipPath } });
        expect(result.isError).toBe(true);
        const error = {
          disabled: 'Absolute paths are required',
          outside: 'must be inside OVERLEAF_IMPORT_DIR',
          symlink: 'must be inside OVERLEAF_IMPORT_DIR',
          directory: 'regular file',
          oversize: '50 MiB',
        }[kind];
        expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining(error) })]);
        expect(fetchMock).not.toHaveBeenCalled();
      }, { importDir: kind === 'disabled' ? undefined : importDir });
    }
  );

  it('reports an Overleaf ZIP rejection without replaying the upload', async () => {
    await withClient(async (client, fetchMock) => {
      const result = await client.callTool({
        name: 'import_project_zip', arguments: { zipPath: 'draft.ZIP' },
      });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining('invalid zip') })]);
      expect(fetchMock.mock.calls.filter(([url]) => url === `${baseUrl}/project/new/upload`)).toHaveLength(1);
    }, { importDir, result: Response.json({ success: false, error: 'invalid zip' }, { status: 422 }) });
  });
});
