import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { attachShutdownHandlers, createMcpServer } from '../src/server.js';
import type { OverleafService } from '../src/overleaf/service.js';

function makeMockService(): OverleafService {
  return {
    listProjects: vi.fn(async () => [{ id: 'p1', name: 'Paper One', accessLevel: 'owner' }]),
    listFiles: vi.fn(async () => ({
      projectId: 'p1',
      projectName: 'Paper One',
      rootDocPath: 'main.tex',
      files: [{ id: 'd1', path: 'main.tex', type: 'doc', name: 'main.tex', parentFolderId: 'r1' }],
    })),
    statusSummary: vi.fn(async () => ({
      projectId: 'p1',
      projectName: 'Paper One',
      totalFiles: 1,
      mainFile: 'main.tex',
      compiler: 'xelatex',
      sections: [{ type: 'section', title: 'Intro', index: 0 }],
    })),
    readFile: vi.fn(async () => ({
      filePath: 'main.tex',
      content: '\\section{Intro}\nHello',
      version: 3,
    })),
    getSections: vi.fn(async () => [{ type: 'section', title: 'Intro', index: 0 }]),
    getSectionContent: vi.fn(async () => ({
      filePath: 'main.tex',
      content: '\\section{Intro}\nHello',
      version: 3,
    })),
    writeFile: vi.fn(async () => ({ filePath: 'main.tex', fromVersion: 3, toVersion: 4 })),
    writeSection: vi.fn(async () => ({ filePath: 'main.tex', fromVersion: 4, toVersion: 5 })),
    createFile: vi.fn(async () => ({
      filePath: 'sections/new.tex',
      docId: 'd2',
      createdFolders: ['sections'],
    })),
    uploadFile: vi.fn(async () => ({
      filePath: 'images/figure.png',
      fileId: 'f1',
      createdFolders: ['images'],
    })),
    compileProject: vi.fn(async () => ({
      status: 'success',
      errors: [],
      warnings: [],
      logExcerpt: 'Output written on output.pdf',
    })),
    downloadPdf: vi.fn(async () => ({
      localPath: '/tmp/report.pdf',
      size: 1234,
      pages: 2,
      status: 'success',
    })),
    setProjectSettings: vi.fn(async () => ({
      projectId: 'p1',
      compiler: 'lualatex',
      rootDocPath: 'main.tex',
    })),
    renameEntity: vi.fn(async () => ({ entityId: 'd1', entityType: 'doc', name: 'renamed.tex' })),
    deleteEntity: vi.fn(async () => ({ entityId: 'd1', entityType: 'doc', deleted: true })),
    renameProject: vi.fn(async () => ({ projectId: 'p1', name: 'Renamed' })),
    trashProject: vi.fn(async () => ({ projectId: 'p1', trashed: true })),
    deleteProject: vi.fn(async () => ({ projectId: 'p1', deleted: true })),
  } as unknown as OverleafService;
}

describe('MCP server', () => {
  it('lists all 20 tools and delegates validated tool calls', async () => {
    const service = makeMockService();
    const server = createMcpServer(service, ['my-secret-pw']);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
    await client.connect(clientTransport);

    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual([
      'list_projects',
      'create_project',
      'import_project_zip',
      'list_files',
      'status_summary',
      'read_file',
      'get_sections',
      'get_section_content',
      'write_file',
      'write_section',
      'create_file',
      'upload_file',
      'compile_project',
      'download_pdf',
      'set_project_settings',
      'rename_entity',
      'delete_entity',
      'rename_project',
      'trash_project',
      'delete_project',
    ]);

    const readRes = await client.callTool({
      name: 'read_file',
      arguments: { filePath: 'main.tex' },
    });
    expect(readRes.isError).not.toBe(true);
    expect((readRes.content as Array<{ text: string }>)[0].text).toContain('version');
    expect(service.readFile).toHaveBeenCalledWith({ filePath: 'main.tex', project: undefined });

    const writeSecRes = await client.callTool({
      name: 'write_section',
      arguments: {
        filePath: 'main.tex',
        sectionTitle: 'Intro',
        newContent: '\\section{Intro}\nUpdated',
        sectionIndex: 0,
      },
    });
    expect(writeSecRes.isError).not.toBe(true);
    expect(service.writeSection).toHaveBeenCalledWith({
      filePath: 'main.tex',
      sectionTitle: 'Intro',
      newContent: '\\section{Intro}\nUpdated',
      sectionIndex: 0,
      project: undefined,
      expectedVersion: undefined,
      force: undefined,
    });

    const createRes = await client.callTool({
      name: 'create_file',
      arguments: { filePath: 'sections/new.tex', content: 'hi' },
    });
    expect(createRes.isError).not.toBe(true);
    expect(service.createFile).toHaveBeenCalledWith({
      filePath: 'sections/new.tex',
      content: 'hi',
      project: undefined,
    });

    const uploadRes = await client.callTool({
      name: 'upload_file',
      arguments: {
        localPath: 'figure.png',
        filePath: 'images/figure.png',
        project: 'p1',
      },
    });
    expect(uploadRes.isError).not.toBe(true);
    expect(service.uploadFile).toHaveBeenCalledWith({
      localPath: 'figure.png',
      filePath: 'images/figure.png',
      project: 'p1',
    });

    const compileRes = await client.callTool({
      name: 'compile_project',
      arguments: { rootDocPath: 'main.tex' },
    });
    expect(compileRes.isError).not.toBe(true);
    expect(service.compileProject).toHaveBeenCalledWith({
      project: undefined,
      rootDocPath: 'main.tex',
    });

    const downloadRes = await client.callTool({
      name: 'download_pdf',
      arguments: { localPath: '/tmp/report.pdf', overwrite: false },
    });
    expect(downloadRes.isError).not.toBe(true);
    expect(service.downloadPdf).toHaveBeenCalledWith({
      localPath: '/tmp/report.pdf',
      project: undefined,
      rootDocPath: undefined,
      overwrite: false,
    });

    const settingsRes = await client.callTool({
      name: 'set_project_settings',
      arguments: { compiler: 'lualatex', rootDocPath: 'main.tex' },
    });
    expect(settingsRes.isError).not.toBe(true);
    expect(service.setProjectSettings).toHaveBeenCalledWith({
      compiler: 'lualatex',
      rootDocPath: 'main.tex',
      project: undefined,
    });

    const renameEntityRes = await client.callTool({
      name: 'rename_entity',
      arguments: { project: 'p1', entityId: 'd1', entityType: 'doc', name: 'renamed.tex' },
    });
    expect(renameEntityRes.isError).not.toBe(true);
    expect(service.renameEntity).toHaveBeenCalledWith({
      project: 'p1',
      entityId: 'd1',
      entityType: 'doc',
      name: 'renamed.tex',
    });

    for (const [name, arguments_] of [
      ['delete_entity', { project: 'p1', entityId: 'd1', entityType: 'doc', confirm: true }],
      ['rename_project', { projectId: 'p1', name: 'Renamed' }],
      ['trash_project', { projectId: 'p1', confirm: true }],
      ['delete_project', { projectId: 'p1', confirm: true }],
    ] as const) {
      const res = await client.callTool({ name, arguments: arguments_ });
      expect(res.isError).not.toBe(true);
    }

    await client.close();
    await server.close();
  });

  it('masks secrets in returned tool errors', async () => {
    const service = makeMockService();
    (service.readFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Failed with my-secret-pw and overleaf.sid=abc123')
    );

    const server = createMcpServer(service, ['my-secret-pw']);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
    await client.connect(clientTransport);

    const res = await client.callTool({
      name: 'read_file',
      arguments: { filePath: 'main.tex' },
    });
    expect(res.isError).toBe(true);
    const text = (res.content as Array<{ text: string }>)[0].text;
    expect(text).not.toContain('my-secret-pw');
    expect(text).not.toContain('abc123');
    expect(text).toContain('***');

    await client.close();
    await server.close();
  });

  it('closes realtime sockets, MCP server, and exits once on stdin end/close', async () => {
    const fakeStdin = new EventEmitter() as unknown as NodeJS.ReadStream;
    const fakeProc = new EventEmitter() as unknown as NodeJS.Process;
    const closeRealtime = vi.fn();
    const closeServer = vi.fn(async () => {});
    const exitFn = vi.fn();

    attachShutdownHandlers({
      stdin: fakeStdin,
      proc: fakeProc,
      onClose: closeRealtime,
      closeServer,
      exit: exitFn,
    });

    (fakeStdin as unknown as EventEmitter).emit('end');
    (fakeStdin as unknown as EventEmitter).emit('close');
    await new Promise((r) => setTimeout(r, 10));

    expect(closeRealtime).toHaveBeenCalledTimes(1);
    expect(closeServer).toHaveBeenCalledTimes(1);
    expect(exitFn).toHaveBeenCalledWith(0);
  });
});
