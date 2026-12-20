import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { flattenProjectTree, normalizeProjectPath } from '../src/overleaf/tree.js';
import { OverleafService } from '../src/overleaf/service.js';
import type { OverleafHttpClient, ProjectSummary } from '../src/overleaf/http-client.js';
import type {
  OverleafProjectPayload,
  OverleafRealtimeClient,
} from '../src/overleaf/socket09-client.js';
import { OverleafMcpError } from '../src/errors.js';

function makeFixture() {
  const projects: ProjectSummary[] = [
    { id: 'p1', name: 'Paper One', accessLevel: 'owner' },
    { id: 'p2', name: 'Paper Two', accessLevel: 'readAndWrite' },
  ];

  const tree: OverleafProjectPayload = {
    _id: 'p1',
    name: 'Paper One',
    rootDoc_id: 'd-main',
    compiler: 'xelatex',
    rootFolder: [
      {
        _id: 'root-1',
        name: 'rootFolder',
        docs: [{ _id: 'd-main', name: 'main.tex' }],
        fileRefs: [{ _id: 'f-img', name: 'fig.png' }],
        folders: [
          {
            _id: 'fld-sec',
            name: 'sections',
            docs: [{ _id: 'd-intro', name: 'intro.tex' }],
            fileRefs: [],
            folders: [],
          },
        ],
      },
    ],
  };

  let docState = {
    content: '\\documentclass{article}\n\\begin{document}\n\\section{Intro}\nHello world.\n\\end{document}',
    version: 5,
    docType: 'standard',
  };

  const createdFolders: Array<{ name: string; parent: string }> = [];
  const createdDocs: Array<{ name: string; parent: string }> = [];
  const appliedUpdates: Array<{ docId: string; v: number; op: unknown[] }> = [];

  const httpClient = {
    listProjects: vi.fn(async () => projects),
    importProjectZip: vi.fn(async () => ({ projectId: 'new-project' })),
    createFolder: vi.fn(async (_pid: string, name: string, parent: string) => {
      createdFolders.push({ name, parent });
      return { _id: `fld-${name}`, name };
    }),
    createDoc: vi.fn(async (_pid: string, name: string, parent: string) => {
      createdDocs.push({ name, parent });
      return { _id: `doc-${name}`, name };
    }),
    setProjectSettings: vi.fn(async () => {}),
    renameEntity: vi.fn(async () => {}),
    deleteEntity: vi.fn(async () => {}),
    renameProject: vi.fn(async () => {}),
    trashProject: vi.fn(async () => {}),
    deleteProject: vi.fn(async () => {}),
    uploadFile: vi.fn(async (_pid: string, _folderId: string, name: string, _file: Blob) => ({
      _id: `file-${name}`,
    })),
    compileProject: vi.fn(async () => ({
      status: 'failure',
      outputFiles: [
        { type: 'pdf', path: 'output.pdf', url: '/project/p1/build/output/output.pdf' },
      ],
      logText: 'line 1\nOverfull \\hbox (10pt too wide)\nline 2\n! Undefined control sequence.\nl.12 \\badcmd\nLaTeX Warning: Reference `fig:x\' undefined.\nmore log',
    })),
    downloadCompileOutput: vi.fn(async () => new Uint8Array([
      ...Buffer.from('%PDF-1.4\n/Type /Page\n/Type /Page\n%%EOF'),
    ])),
  } as unknown as OverleafHttpClient;

  const realtimeClient = {
    joinProject: vi.fn(async () => tree),
    joinDoc: vi.fn(async () => ({ ...docState })),
    applyOtUpdate: vi.fn(async (_pid: string, docId: string, update: { v: number; op: unknown[] }) => {
      if (update.v !== docState.version) {
        throw new OverleafMcpError('version mismatch', 'OT_ERROR');
      }
      appliedUpdates.push({ docId, v: update.v, op: update.op });
      docState = { ...docState, version: docState.version + 1 };
      return docState.version;
    }),
    registerCreatedFolder: vi.fn(),
    registerCreatedDoc: vi.fn(),
    registerCreatedFile: vi.fn(),
  } as unknown as OverleafRealtimeClient;

  return {
    httpClient,
    realtimeClient,
    createdFolders,
    createdDocs,
    appliedUpdates,
    setDocState: (next: Partial<typeof docState>) => {
      docState = { ...docState, ...next };
    },
  };
}

describe('tree helpers', () => {
  it('rejects path traversal and absolute paths', () => {
    expect(() => normalizeProjectPath('../etc/passwd')).toThrow(OverleafMcpError);
    expect(() => normalizeProjectPath('/abs/path.tex')).toThrow(OverleafMcpError);
    expect(() => normalizeProjectPath('')).toThrow(OverleafMcpError);
    expect(normalizeProjectPath('sections/intro.tex')).toBe('sections/intro.tex');
  });

  it('requires the resolved ZIP path to keep its .zip extension', async () => {
    const root = await mkdtemp(join(tmpdir(), 'overleaf-upload-'));
    const pdfPath = join(root, 'paper.pdf');
    const zipAlias = join(root, 'paper.zip');
    await writeFile(pdfPath, Buffer.from('not a zip'));
    await symlink(pdfPath, zipAlias);

    try {
      const { httpClient, realtimeClient } = makeFixture();
      const svc = new OverleafService(httpClient, realtimeClient);
      await expect(svc.importProjectZip({ zipPath: zipAlias })).rejects.toThrow(/must use \.zip/);
      expect(httpClient.importProjectZip).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('flattens rootFolder into entities and folder path map', () => {
    const res = flattenProjectTree({
      _id: 'root-1',
      name: 'rootFolder',
      docs: [{ _id: 'd1', name: 'main.tex' }],
      fileRefs: [{ _id: 'f1', name: 'fig.png' }],
      folders: [{ _id: 'fld1', name: 'sections', docs: [{ _id: 'd2', name: 'a.tex' }], folders: [] }],
    });
    expect(res.rootFolderId).toBe('root-1');
    expect(res.foldersByPath.get('sections')).toBe('fld1');
    expect(res.entities.map((e) => `${e.type}:${e.path}`)).toEqual([
      'file:fig.png',
      'doc:main.tex',
      'doc:sections/a.tex',
    ]);
  });
});

describe('OverleafService', () => {
  it('resolves project by id, case-insensitive name, or defaultProject', async () => {
    const { httpClient, realtimeClient } = makeFixture();
    const svcNoDefault = new OverleafService(httpClient, realtimeClient);

    await expect(svcNoDefault.listFiles()).rejects.toThrow(/Paper One/);
    const byName = await svcNoDefault.listFiles({ project: 'paper one' });
    expect(byName.projectId).toBe('p1');
    expect(byName.rootDocPath).toBe('main.tex');

    const svcWithDefault = new OverleafService(httpClient, realtimeClient, {
      defaultProject: 'p1',
    });
    const byDefault = await svcWithDefault.listFiles();
    expect(byDefault.projectId).toBe('p1');
  });

  it('returns and updates project compiler and main document', async () => {
    const { httpClient, realtimeClient } = makeFixture();
    const svc = new OverleafService(httpClient, realtimeClient, { defaultProject: 'p1' });

    const status = await svc.statusSummary();
    expect(status.compiler).toBe('xelatex');

    const result = await svc.setProjectSettings({
      compiler: 'lualatex',
      rootDocPath: 'sections/intro.tex',
    });
    expect(httpClient.setProjectSettings).toHaveBeenCalledWith('p1', {
      compiler: 'lualatex',
      rootDocId: 'd-intro',
    });
    expect(result).toEqual({
      projectId: 'p1',
      compiler: 'lualatex',
      rootDocPath: 'sections/intro.tex',
    });
  });

  it('renames entities and guards delete and project trash operations', async () => {
    const { httpClient, realtimeClient } = makeFixture();
    const svc = new OverleafService(httpClient, realtimeClient, { defaultProject: 'p1' });

    await expect(
      svc.renameEntity({ project: 'p1', entityId: 'd-main', entityType: 'doc', name: 'report.tex' })
    ).resolves.toEqual({ entityId: 'd-main', entityType: 'doc', name: 'report.tex' });
    expect(httpClient.renameEntity).toHaveBeenCalledWith('p1', 'doc', 'd-main', 'report.tex');

    await expect(
      svc.deleteEntity({ project: 'p1', entityId: 'f-img', entityType: 'file', confirm: false })
    ).rejects.toThrow(/confirm: true/);
    await expect(
      svc.deleteEntity({ project: 'p1', entityId: 'f-img', entityType: 'file', confirm: true })
    ).resolves.toEqual({ entityId: 'f-img', entityType: 'file', deleted: true });
    expect(httpClient.deleteEntity).toHaveBeenCalledWith('p1', 'file', 'f-img');

    await expect(
      svc.renameProject({ projectId: 'p1', name: 'Renamed Paper' })
    ).resolves.toEqual({ projectId: 'p1', name: 'Renamed Paper' });

    await expect(
      svc.trashProject({ projectId: 'p1', confirm: false })
    ).rejects.toThrow(/confirm: true/);
    await expect(
      svc.trashProject({ projectId: 'p1', confirm: true })
    ).resolves.toEqual({ projectId: 'p1', trashed: true });

    await expect(
      svc.deleteProject({ projectId: 'p1', confirm: false })
    ).rejects.toThrow(/confirm: true/);
    await expect(
      svc.deleteProject({ projectId: 'p1', confirm: true })
    ).resolves.toEqual({ projectId: 'p1', deleted: true });
    expect(httpClient.deleteProject).toHaveBeenCalledWith('p1');
  });

  it('rejects binary file entities on readFile', async () => {
    const { httpClient, realtimeClient } = makeFixture();
    const svc = new OverleafService(httpClient, realtimeClient, { defaultProject: 'p1' });

    await expect(svc.readFile({ filePath: 'fig.png' })).rejects.toThrow(/binary/i);
  });

  it('enforces stale-read conflict guard unless force=true or expectedVersion matches', async () => {
    const { httpClient, realtimeClient, setDocState, appliedUpdates } = makeFixture();
    const svc = new OverleafService(httpClient, realtimeClient, { defaultProject: 'p1' });

    const first = await svc.readFile({ filePath: 'main.tex' });
    expect(first.version).toBe(5);

    // Simulate concurrent browser edit bumping version to 6
    setDocState({ version: 6 });

    await expect(
      svc.writeFile({ filePath: 'main.tex', content: 'new text' })
    ).rejects.toThrow(/changed.*re-read/i);
    expect(appliedUpdates).toHaveLength(0);

    // Passing expectedVersion=6 or force=true allows the write
    const forced = await svc.writeFile({
      filePath: 'main.tex',
      content: 'new text',
      force: true,
    });
    expect(forced).toEqual({ filePath: 'main.tex', fromVersion: 6, toVersion: 7 });
    expect(appliedUpdates).toHaveLength(1);
  });

  it('creates only missing intermediate folders on createFile and updates project tree for follow-up operations', async () => {
    const { httpClient, realtimeClient, createdFolders, createdDocs, appliedUpdates } = makeFixture();
    // Simulate real OverleafRealtimeClient mutations when registerCreatedFolder/Doc are called
    let liveTree: OverleafProjectPayload | undefined;
    (realtimeClient.joinProject as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      if (!liveTree) {
        liveTree = {
          _id: 'p1',
          name: 'Paper One',
          rootDoc_id: 'd-main',
          rootFolder: [
            {
              _id: 'root-1',
              name: 'rootFolder',
              docs: [{ _id: 'd-main', name: 'main.tex' }],
              fileRefs: [{ _id: 'f-img', name: 'fig.png' }],
              folders: [
                {
                  _id: 'fld-sec',
                  name: 'sections',
                  docs: [{ _id: 'd-intro', name: 'intro.tex' }],
                  fileRefs: [],
                  folders: [],
                },
              ],
            },
          ],
        };
      }
      return liveTree;
    });
    (realtimeClient as unknown as { registerCreatedFolder: ReturnType<typeof vi.fn> }).registerCreatedFolder = vi.fn(
      (_pid: string, parentId: string, folder: { _id: string; name: string }) => {
        const sec = liveTree!.rootFolder[0].folders!.find((f) => f._id === parentId);
        sec?.folders?.push({ ...folder, docs: [], fileRefs: [], folders: [] });
      }
    );
    (realtimeClient as unknown as { registerCreatedDoc: ReturnType<typeof vi.fn> }).registerCreatedDoc = vi.fn(
      (_pid: string, parentId: string, doc: { _id: string; name: string }) => {
        const ch1 = liveTree!.rootFolder[0].folders![0].folders!.find((f) => f._id === parentId);
        ch1?.docs?.push(doc);
      }
    );

    const svc = new OverleafService(httpClient, realtimeClient, { defaultProject: 'p1' });

    const res = await svc.createFile({
      filePath: 'sections/ch1/new.tex',
      content: '\\section{Chapter 1}',
    });

    expect(createdFolders).toEqual([{ name: 'ch1', parent: 'fld-sec' }]);
    expect(createdDocs).toEqual([{ name: 'new.tex', parent: 'fld-ch1' }]);
    expect(res).toEqual({
      filePath: 'sections/ch1/new.tex',
      docId: 'doc-new.tex',
      createdFolders: ['sections/ch1'],
    });
    expect(appliedUpdates).toHaveLength(1);

    const files = await svc.listFiles();
    expect(files.files.some((f) => f.path === 'sections/ch1/new.tex')).toBe(true);
    await expect(svc.createFile({ filePath: 'sections/ch1/new.tex' })).rejects.toThrow(/already exists/i);
  });

  it('uploads local files into project paths and creates missing folders', async () => {
    const importDir = await mkdtemp(join(tmpdir(), 'overleaf-upload-'));
    const contents = Buffer.from('fake png bytes');
    await writeFile(join(importDir, 'dashboard.png'), contents);

    try {
      const { httpClient, realtimeClient } = makeFixture();
      const svc = new OverleafService(httpClient, realtimeClient, {
        defaultProject: 'p1',
        importDir,
      });

      const result = await svc.uploadFile({
        localPath: 'dashboard.png',
        filePath: 'screenshots/dashboard.png',
      });

      expect(httpClient.createFolder).toHaveBeenCalledWith('p1', 'screenshots', 'root-1');
      const [projectId, folderId, name, uploadedFile] =
        (httpClient.uploadFile as ReturnType<typeof vi.fn>).mock.calls[0];
      expect([projectId, folderId, name]).toEqual(['p1', 'fld-screenshots', 'dashboard.png']);
      expect(uploadedFile.type).toBe('image/png');
      expect(Buffer.from(await uploadedFile.arrayBuffer())).toEqual(contents);
      expect(realtimeClient.registerCreatedFile).toHaveBeenCalledWith('p1', 'fld-screenshots', {
        _id: 'file-dashboard.png',
        name: 'dashboard.png',
      });
      expect(result).toEqual({
        filePath: 'screenshots/dashboard.png',
        fileId: 'file-dashboard.png',
        createdFolders: ['screenshots'],
      });
      const absoluteResult = await svc.uploadFile({
        localPath: join(importDir, 'dashboard.png'),
        filePath: 'screenshots/second.png',
      });
      expect(absoluteResult.filePath).toBe('screenshots/second.png');
      expect(httpClient.uploadFile).toHaveBeenCalledTimes(2);
    } finally {
      await rm(importDir, { recursive: true, force: true });
    }
  });

  it('accepts absolute upload paths without OVERLEAF_IMPORT_DIR, including benign dot-parent paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'overleaf-upload-'));
    const imagePath = join(root, '.gemini', 'antigravity-cli', 'brain', 'images', 'figure.png');
    await mkdir(join(root, '.gemini', 'antigravity-cli', 'brain', 'images'), { recursive: true });
    await writeFile(imagePath, Buffer.from('png'));

    try {
      const { httpClient, realtimeClient } = makeFixture();
      const svc = new OverleafService(httpClient, realtimeClient, { defaultProject: 'p1' });
      const result = await svc.uploadFile({
        localPath: imagePath,
        filePath: 'images/figure.png',
      });
      expect(result.filePath).toBe('images/figure.png');
      expect(httpClient.uploadFile).toHaveBeenCalledOnce();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['font.ttf', 'font.otf'])(
    'accepts direct upload of %s',
    async (filename) => {
      const root = await mkdtemp(join(tmpdir(), 'overleaf-font-'));
      const fontPath = join(root, filename);
      await writeFile(fontPath, Buffer.from('font data'));

      try {
        const { httpClient, realtimeClient } = makeFixture();
        const svc = new OverleafService(httpClient, realtimeClient, { defaultProject: 'p1' });
        const result = await svc.uploadFile({
          localPath: fontPath,
          filePath: `fonts/${filename}`,
        });
        expect(result.filePath).toBe(`fonts/${filename}`);
        expect(httpClient.uploadFile).toHaveBeenCalledOnce();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it('requires absolute upload and ZIP paths when OVERLEAF_IMPORT_DIR is unset', async () => {
    const { httpClient, realtimeClient } = makeFixture();
    const svc = new OverleafService(httpClient, realtimeClient);

    await expect(
      svc.uploadFile({ localPath: 'figure.png', filePath: 'images/figure.png' })
    ).rejects.toThrow(/Absolute paths are required/);
    await expect(svc.importProjectZip({ zipPath: 'paper.zip' })).rejects.toThrow(
      /Absolute paths are required/
    );
    expect(httpClient.listProjects).not.toHaveBeenCalled();
  });

  it('checks ZIP extension on the resolved path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'overleaf-upload-'));
    const archiveTarget = join(root, 'archive.pdf');
    const zipAlias = join(root, 'archive.zip');
    const sensitiveZipAlias = join(root, 'system.zip');
    await writeFile(archiveTarget, Buffer.from('not a zip'));
    await symlink(archiveTarget, zipAlias);
    await symlink('/etc/passwd', sensitiveZipAlias);

    try {
      const { httpClient, realtimeClient } = makeFixture();
      const svc = new OverleafService(httpClient, realtimeClient);
      await expect(svc.importProjectZip({ zipPath: zipAlias })).rejects.toThrow(/must use \.zip/);
      await expect(
        svc.importProjectZip({ zipPath: sensitiveZipAlias })
      ).rejects.toThrow(/sensitive locations/);
      expect(httpClient.importProjectZip).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['.env', '.key', '.pem', '.json', '.sh', 'id_rsa'])(
    'rejects direct uploads with disallowed or missing extension: %s',
    async (filename) => {
      const root = await mkdtemp(join(tmpdir(), 'overleaf-upload-'));
      const path = join(root, filename);
      await writeFile(path, Buffer.from('not for upload'));

      try {
        const { httpClient, realtimeClient } = makeFixture();
        const svc = new OverleafService(httpClient, realtimeClient);
        await expect(
          svc.uploadFile({ localPath: path, filePath: 'images/asset.png' })
        ).rejects.toThrow();
        expect(httpClient.listProjects).not.toHaveBeenCalled();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it('resolves symlinks before enforcing extension and sensitive-path guards', async () => {
    const root = await mkdtemp(join(tmpdir(), 'overleaf-upload-'));
    const secret = join(root, 'private.key');
    const extensionAlias = join(root, 'looks-safe.png');
    const image = join(root, 'image.png');
    const privateAlias = join(root, 'looks-private.key');
    const sensitiveAlias = join(root, 'system-file.png');
    await writeFile(secret, Buffer.from('secret'));
    await writeFile(image, Buffer.from('image'));
    await symlink(secret, extensionAlias);
    await symlink(image, privateAlias);
    await symlink('/etc/passwd', sensitiveAlias);

    try {
      const { httpClient, realtimeClient } = makeFixture();
      const svc = new OverleafService(httpClient, realtimeClient);
      await expect(
        svc.uploadFile({ localPath: extensionAlias, filePath: 'images/asset.png' })
      ).rejects.toThrow(/supported report asset extensions/);
      await expect(
        svc.uploadFile({ localPath: privateAlias, filePath: 'images/asset.png' })
      ).rejects.toThrow(/supported report asset extensions/);
      await expect(
        svc.uploadFile({ localPath: sensitiveAlias, filePath: 'images/asset.png' })
      ).rejects.toThrow(/sensitive locations/);
      expect(httpClient.listProjects).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('blocks sensitive directories, password files, hidden basenames, and .git paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'overleaf-upload-'));
    const home = join(root, 'home');
    const deniedPaths = [
      '/etc/passwd',
      '/proc/version',
      '/sys/kernel/uevent_seqnum',
      '/dev/null',
      join(root, '.git', 'asset.png'),
      join(home, '.ssh', 'asset.png'),
      join(home, '.aws', 'asset.png'),
      join(home, '.gnupg', 'asset.png'),
      join(home, '.kube', 'asset.png'),
      join(home, '.config', 'overleaf-mcp', 'asset.png'),
    ];
    const passwordFile = join(root, 'credentials.png');
    const hiddenFile = join(root, '.secret.png');
    await mkdir(join(root, '.git'), { recursive: true });
    for (const dir of [
      join(home, '.ssh'),
      join(home, '.aws'),
      join(home, '.gnupg'),
      join(home, '.kube'),
      join(home, '.config', 'overleaf-mcp'),
    ]) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'asset.png'), Buffer.from('blocked'));
    }
    await writeFile(join(root, '.git', 'asset.png'), Buffer.from('blocked'));
    await writeFile(passwordFile, Buffer.from('blocked'));
    await writeFile(hiddenFile, Buffer.from('blocked'));

    vi.stubEnv('HOME', home);
    try {
      const { httpClient, realtimeClient } = makeFixture();
      const svc = new OverleafService(httpClient, realtimeClient, { passwordFile });
      for (const path of [...deniedPaths, passwordFile, hiddenFile]) {
        await expect(
          svc.uploadFile({ localPath: path, filePath: 'images/asset.png' })
        ).rejects.toThrow();
      }
      expect(httpClient.listProjects).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('restricts local uploads to OVERLEAF_IMPORT_DIR and rejects existing destinations', async () => {
    const root = await mkdtemp(join(tmpdir(), 'overleaf-upload-'));
    const importDir = join(root, 'allowed');
    await mkdir(importDir);
    await writeFile(join(importDir, 'figure.png'), Buffer.from('image bytes'));
    await writeFile(join(root, 'outside.png'), Buffer.from('outside'));
    await symlink(join(root, 'outside.png'), join(importDir, 'escaping-link.png'));

    try {
      const outsideFixture = makeFixture();
      const outside = new OverleafService(
        outsideFixture.httpClient,
        outsideFixture.realtimeClient,
        { importDir }
      );
      await expect(
        outside.uploadFile({ localPath: '../outside.png', filePath: 'figure.png' })
      ).rejects.toThrow(/inside OVERLEAF_IMPORT_DIR/);
      await expect(
        outside.uploadFile({ localPath: 'escaping-link.png', filePath: 'images/linked.png' })
      ).rejects.toThrow(/inside OVERLEAF_IMPORT_DIR/);

      const { httpClient, realtimeClient } = makeFixture();
      const svc = new OverleafService(httpClient, realtimeClient, {
        defaultProject: 'p1',
        importDir,
      });
      await expect(
        svc.uploadFile({ localPath: 'figure.png', filePath: 'fig.png' })
      ).rejects.toThrow(/already exists/);
      expect(httpClient.uploadFile).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('forwards both rootDocId and rootResourcePath in compileProject and extracts errors', async () => {
    const { httpClient, realtimeClient } = makeFixture();
    const svc = new OverleafService(httpClient, realtimeClient, { defaultProject: 'p1' });

    const res = await svc.compileProject({ rootDocPath: 'sections/intro.tex' });
    expect(httpClient.compileProject).toHaveBeenCalledWith('p1', {
      rootDocId: 'd-intro',
      rootResourcePath: 'sections/intro.tex',
    });
    expect(res.status).toBe('failure');
    expect(res.errors[0]).toContain('! Undefined control sequence.');
    expect(res.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining('Overfull'),
      expect.stringContaining('Reference'),
    ]));
    expect(res.logExcerpt).toContain('! Undefined control sequence.');
  });

  it('downloads a compiled PDF and reports size and page count', async () => {
    const root = await mkdtemp(join(tmpdir(), 'overleaf-pdf-'));
    const destination = join(root, 'report.pdf');
    try {
      const { httpClient, realtimeClient } = makeFixture();
      const svc = new OverleafService(httpClient, realtimeClient, { defaultProject: 'p1' });
      const res = await svc.downloadPdf({
        localPath: destination,
        rootDocPath: 'main.tex',
      });
      expect(httpClient.downloadCompileOutput).toHaveBeenCalledWith(
        '/project/p1/build/output/output.pdf'
      );
      expect(res.localPath).toBe(destination);
      expect(res.size).toBeGreaterThan(0);
      expect(res.pages).toBe(2);
      expect(res.status).toBe('failure');
      await expect(svc.downloadPdf({ localPath: destination })).rejects.toThrow(/already exists/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects relative, non-PDF, hidden, and overwrite-disabled PDF destinations', async () => {
    const root = await mkdtemp(join(tmpdir(), 'overleaf-pdf-'));
    const existing = join(root, 'existing.pdf');
    await writeFile(existing, Buffer.from('old'));
    try {
      const { httpClient, realtimeClient } = makeFixture();
      const svc = new OverleafService(httpClient, realtimeClient, { defaultProject: 'p1' });
      await expect(svc.downloadPdf({ localPath: 'report.pdf' })).rejects.toThrow(/Absolute/);
      await expect(svc.downloadPdf({ localPath: join(root, 'report.txt') })).rejects.toThrow(/\.pdf/);
      await expect(svc.downloadPdf({ localPath: join(root, '.hidden.pdf') })).rejects.toThrow(/Hidden/);
      await expect(svc.downloadPdf({ localPath: existing })).rejects.toThrow(/already exists/);

      const replaced = await svc.downloadPdf({ localPath: existing, overwrite: true });
      expect(replaced.size).toBeGreaterThan(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serializes concurrent writeFile calls on the same document', async () => {
    const { httpClient, realtimeClient, setDocState, appliedUpdates } = makeFixture();
    const order: string[] = [];

    (realtimeClient.joinDoc as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      order.push('join');
      return { content: 'a', version: 5 + appliedUpdates.length, docType: 'standard' };
    });
    (realtimeClient.applyOtUpdate as ReturnType<typeof vi.fn>).mockImplementation(
      async (_pid: string, docId: string, update: { v: number; op: unknown[] }) => {
        order.push(`apply-${update.v}`);
        appliedUpdates.push({ docId, v: update.v, op: update.op });
        const nextV = update.v + 1;
        setDocState({ version: nextV });
        return nextV;
      }
    );

    const svc = new OverleafService(httpClient, realtimeClient, { defaultProject: 'p1' });
    const [r1, r2] = await Promise.all([
      svc.writeFile({ filePath: 'main.tex', content: 'b', force: true }),
      svc.writeFile({ filePath: 'main.tex', content: 'c', force: true }),
    ]);

    expect(r1.toVersion).toBe(6);
    expect(r2.fromVersion).toBe(6);
    expect(r2.toVersion).toBe(7);
    expect(order).toEqual(['join', 'apply-5', 'join', 'apply-6']);
  });
});
