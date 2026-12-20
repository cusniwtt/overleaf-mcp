import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, writeFile as writeLocalFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { OverleafMcpError } from '../errors.js';
import {
  extractSectionContent,
  parseSections,
  replaceSectionContent,
  type LatexSection,
} from '../latex/sections.js';
import type { OverleafHttpClient, ProjectSummary } from './http-client.js';
import { computeOtOps } from './ot-diff.js';
import type { OverleafRealtimeClient } from './socket09-client.js';
import {
  flattenProjectTree,
  normalizeProjectPath,
  resolveEntityPath,
  type FlattenedTree,
  type ProjectEntity,
} from './tree.js';

export interface OverleafServiceOptions {
  defaultProject?: string;
  importDir?: string;
  passwordFile?: string;
}

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const UPLOAD_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.svg', '.eps',
  '.ttf', '.otf', '.bib', '.tex', '.sty', '.cls', '.bst', '.csv', '.tsv', '.txt', '.md',
]);

function requireInsideImportDir(
  dir: string,
  path: string,
  errorCode: 'INVALID_FILE' | 'INVALID_ZIP'
): void {
  const rel = relative(dir, path);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    const label = errorCode === 'INVALID_ZIP' ? 'ZIP' : 'File';
    throw new OverleafMcpError(`${label} path must be inside OVERLEAF_IMPORT_DIR.`, errorCode);
  }
}

function isPathInside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function assertAllowedExtensions(
  inputPath: string,
  resolvedPath: string,
  allowedExtensions: ReadonlySet<string>,
  errorCode: 'INVALID_FILE' | 'INVALID_ZIP',
  label: 'file' | 'ZIP'
): void {
  const extensions = [extname(inputPath).toLowerCase(), extname(resolvedPath).toLowerCase()];
  if (extensions.some((extension) => !allowedExtensions.has(extension))) {
    const allowed = label === 'ZIP' ? '.zip' : 'supported report asset extensions';
    throw new OverleafMcpError(`${label} must use ${allowed}.`, errorCode);
  }
}

async function assertSafeDirectPath(
  inputPath: string,
  resolvedPath: string,
  passwordFile: string | undefined,
  errorCode: 'INVALID_FILE' | 'INVALID_ZIP',
  checkHiddenBasename = true
): Promise<void> {
  const sensitiveDirectories = [
    '/etc',
    '/proc',
    '/sys',
    '/dev',
    resolve(homedir(), '.ssh'),
    resolve(homedir(), '.aws'),
    resolve(homedir(), '.gnupg'),
    resolve(homedir(), '.kube'),
    resolve(homedir(), '.config', 'overleaf-mcp'),
  ];
  const passwordPaths = passwordFile ? [resolve(passwordFile)] : [];
  if (passwordFile) {
    try {
      passwordPaths.push(await realpath(passwordFile));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new OverleafMcpError(
          'Could not validate OVERLEAF_PASSWORD_FILE before upload.',
          errorCode
        );
      }
    }
  }

  if (
    sensitiveDirectories.some((dir) => isPathInside(dir, resolvedPath)) ||
    resolvedPath.split(sep).includes('.git') ||
    passwordPaths.includes(resolvedPath)
  ) {
    throw new OverleafMcpError('Files in sensitive locations cannot be uploaded.', errorCode);
  }

  if (
    checkHiddenBasename &&
    (basename(inputPath).startsWith('.') || basename(resolvedPath).startsWith('.'))
  ) {
    throw new OverleafMcpError('Hidden filenames cannot be uploaded.', errorCode);
  }
}

async function preparePdfDestination(
  localPath: string,
  importDir: string | undefined,
  passwordFile: string | undefined,
  overwrite: boolean
): Promise<{ resolvedPath: string; existed: boolean }> {
  if (!isAbsolute(localPath)) {
    throw new OverleafMcpError(
      'Absolute localPath is required for PDF downloads.',
      'INVALID_FILE'
    );
  }
  if (extname(localPath).toLowerCase() !== '.pdf') {
    throw new OverleafMcpError('localPath must end in .pdf.', 'INVALID_FILE');
  }

  const destination = resolve(localPath);
  if (basename(destination).startsWith('.')) {
    throw new OverleafMcpError('Hidden PDF filenames cannot be written.', 'INVALID_FILE');
  }

  let existed = false;
  let resolvedDestination = destination;
  try {
    await lstat(destination);
    existed = true;
    resolvedDestination = await realpath(destination);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw err;
  }

  if (existed && !overwrite) {
    throw new OverleafMcpError(
      `PDF destination "${destination}" already exists. Pass overwrite: true to replace it.`,
      'FILE_EXISTS'
    );
  }

  const parent = resolvedDestination === destination ? dirname(destination) : dirname(resolvedDestination);
  const resolvedParent = await realpath(parent).catch(() => undefined);
  if (!resolvedParent) {
    throw new OverleafMcpError(
      `PDF destination parent directory "${parent}" does not exist.`,
      'INVALID_FILE'
    );
  }

  if (importDir) {
    const configuredDir = await realpath(resolve(importDir));
    requireInsideImportDir(configuredDir, resolvedParent, 'INVALID_FILE');
  } else {
    await assertSafeDirectPath(destination, resolvedDestination, passwordFile, 'INVALID_FILE');
    await assertSafeDirectPath(destination, resolvedParent, passwordFile, 'INVALID_FILE', false);
  }

  return { resolvedPath: resolvedDestination, existed };
}

async function readImportFile(
  importDir: string | undefined,
  localPath: string,
  contentType: string,
  label: 'file' | 'ZIP',
  errorCode: 'INVALID_FILE' | 'INVALID_ZIP',
  passwordFile?: string
): Promise<Blob> {
  try {
    const configuredDir = importDir ? resolve(importDir) : undefined;
    const path = configuredDir ? resolve(configuredDir, localPath) : resolve(localPath);
    const absoluteInputPath = isAbsolute(localPath);
    let canonicalPath: string;
    try {
      canonicalPath = await realpath(path);
    } catch (err) {
      if (configuredDir) requireInsideImportDir(configuredDir, path, errorCode);
      if (!absoluteInputPath) {
        throw new OverleafMcpError(
          'Absolute paths are required when OVERLEAF_IMPORT_DIR is not set.',
          errorCode
        );
      }
      throw err;
    }

    if (configuredDir) {
      requireInsideImportDir(configuredDir, path, errorCode);
      requireInsideImportDir(await realpath(configuredDir), canonicalPath, errorCode);
    } else {
      if (!absoluteInputPath) {
        throw new OverleafMcpError(
          'Absolute paths are required when OVERLEAF_IMPORT_DIR is not set.',
          errorCode
        );
      }
      await assertSafeDirectPath(localPath, canonicalPath, passwordFile, errorCode);
    }

    const allowedExtensions =
      label === 'ZIP'
        ? new Set(['.zip'])
        : configuredDir
          ? undefined
          : UPLOAD_EXTENSIONS;
    if (allowedExtensions) {
      assertAllowedExtensions(localPath, canonicalPath, allowedExtensions, errorCode, label);
    }

    const file = await open(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      const { size } = stat;
      if (!stat.isFile() || size === 0 || size > MAX_UPLOAD_BYTES) {
        const description = label === 'ZIP' ? 'ZIP' : 'File';
        throw new OverleafMcpError(
          `${description} must be a nonempty regular file no larger than 50 MiB.`,
          errorCode
        );
      }
      const bytes = new Uint8Array(size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset !== size) {
        throw new OverleafMcpError(
          `${label} size changed while reading it. Try again after it is complete.`,
          errorCode
        );
      }
      return new Blob([bytes.subarray(0, size)], { type: contentType });
    } finally {
      await file.close();
    }
  } catch (err) {
    if (err instanceof OverleafMcpError) throw err;
    const description = label === 'ZIP' ? 'ZIP' : 'file';
    const location = importDir ? 'OVERLEAF_IMPORT_DIR' : 'the absolute path';
    throw new OverleafMcpError(
      `Could not read the ${description} from ${location}.`,
      errorCode
    );
  }
}

function contentTypeForPath(filePath: string): string {
  const types: Record<string, string> = {
    '.bmp': 'image/bmp',
    '.gif': 'image/gif',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.tif': 'image/tiff',
    '.tiff': 'image/tiff',
    '.webp': 'image/webp',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
  };
  return types[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

async function readImportZip(
  importDir: string | undefined,
  zipPath: string,
  passwordFile?: string
): Promise<Blob> {
  return readImportFile(
    importDir,
    zipPath,
    'application/zip',
    'ZIP',
    'INVALID_ZIP',
    passwordFile
  );
}

function extractLatexErrors(logText: string | undefined): {
  errors: string[];
  logExcerpt: string;
} {
  if (!logText) {
    return { errors: [], logExcerpt: '' };
  }
  const lines = logText.split(/\r?\n/);
  const errors: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('!')) {
      errors.push(lines.slice(i, Math.min(lines.length, i + 4)).join('\n'));
    }
  }
  const maxExcerptChars = 4000;
  const logExcerpt =
    logText.length > maxExcerptChars
      ? logText.slice(logText.length - maxExcerptChars)
      : logText;
  return { errors, logExcerpt };
}

function extractLatexWarnings(logText: string | undefined): string[] {
  if (!logText) return [];
  const warnings: string[] = [];
  for (const line of logText.split(/\r?\n/)) {
    const warning = line.trim();
    if (
      warning.startsWith('Overfull \\hbox') ||
      warning.startsWith('Overfull \\vbox') ||
      warning.startsWith('Underfull \\hbox') ||
      warning.startsWith('Underfull \\vbox') ||
      /Character.*|Missing character/.test(warning) ||
      /LaTeX Warning: (Reference|Citation|Label)/.test(warning) ||
      /Package .* Warning:/.test(warning)
    ) {
      if (!warnings.includes(warning)) warnings.push(warning);
      if (warnings.length >= 20) break;
    }
  }
  return warnings;
}

function countPdfPages(bytes: Uint8Array): number | undefined {
  const text = new TextDecoder('latin1').decode(bytes);
  const pages = text.match(/\/Type\s*\/Page\b/g);
  return pages?.length ? pages.length : undefined;
}

/**
 * High-level service coordinating Overleaf HTTP and real-time document operations.
 */
export class OverleafService {
  private readonly httpClient: OverleafHttpClient;
  private readonly realtimeClient: OverleafRealtimeClient;
  private readonly defaultProject?: string;
  private readonly importDir?: string;
  private readonly passwordFile?: string;
  private readonly lastReadVersion = new Map<string, number>();
  private readonly docQueues = new Map<string, Promise<unknown>>();

  constructor(
    httpClient: OverleafHttpClient,
    realtimeClient: OverleafRealtimeClient,
    options: OverleafServiceOptions = {}
  ) {
    this.httpClient = httpClient;
    this.realtimeClient = realtimeClient;
    this.defaultProject = options.defaultProject;
    this.importDir = options.importDir;
    this.passwordFile = options.passwordFile;
  }

  private enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.docQueues.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const cleanup = next.then(
      () => {
        if (this.docQueues.get(key) === cleanup) {
          this.docQueues.delete(key);
        }
      },
      () => {
        if (this.docQueues.get(key) === cleanup) {
          this.docQueues.delete(key);
        }
      }
    );
    this.docQueues.set(key, cleanup);
    return next;
  }

  private async resolveProject(projectRef?: string): Promise<ProjectSummary> {
    const projects = await this.httpClient.listProjects();
    const target = (projectRef ?? this.defaultProject)?.trim();

    if (!target) {
      const list = projects.map((p) => `${p.name} (${p.id})`).join(', ');
      throw new OverleafMcpError(
        `No project specified and OVERLEAF_DEFAULT_PROJECT is not set. Available projects: ${list || '(none)'}`,
        'PROJECT_REQUIRED'
      );
    }

    const byId = projects.find((p) => p.id === target);
    if (byId) return byId;

    const lower = target.toLowerCase();
    const byName = projects.filter((p) => p.name.toLowerCase() === lower);
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) {
      const ids = byName.map((p) => p.id).join(', ');
      throw new OverleafMcpError(
        `Multiple projects match name "${target}" (${ids}). Specify the project ID instead.`,
        'AMBIGUOUS_PROJECT'
      );
    }

    const available = projects.map((p) => `${p.name} (${p.id})`).join(', ');
    throw new OverleafMcpError(
      `Project "${target}" not found. Available projects: ${available || '(none)'}`,
      'PROJECT_NOT_FOUND'
    );
  }

  private async resolveExactProjectId(projectId: string): Promise<ProjectSummary> {
    const projects = await this.httpClient.listProjects();
    const project = projects.find((candidate) => candidate.id === projectId);
    if (!project) {
      throw new OverleafMcpError(
        `Project ID "${projectId}" was not found.`,
        'PROJECT_NOT_FOUND'
      );
    }
    return project;
  }

  private async getProjectTree(
    projectRef?: string
  ): Promise<{ project: ProjectSummary; rootDocId?: string; compiler?: string; tree: FlattenedTree }> {
    const project = await this.resolveProject(projectRef);
    const payload = await this.realtimeClient.joinProject(project.id);
    const tree = flattenProjectTree(payload.rootFolder);
    return {
      project,
      rootDocId: payload.rootDoc_id,
      compiler: payload.compiler,
      tree,
    };
  }

  private async resolveDocEntity(
    filePath: string,
    projectRef?: string
  ): Promise<{ project: ProjectSummary; entity: ProjectEntity }> {
    const { project, tree } = await this.getProjectTree(projectRef);
    const entity = resolveEntityPath(tree.entities, filePath);
    if (entity.type !== 'doc') {
      throw new OverleafMcpError(
        `File "${entity.path}" is a binary file entity and cannot be read or edited as UTF-8 text.`,
        'BINARY_FILE'
      );
    }
    return { project, entity };
  }

  async listProjects(): Promise<ProjectSummary[]> {
    return this.httpClient.listProjects();
  }

  async createProject(input: { name: string }): Promise<{ projectId: string }> {
    return this.httpClient.createProject(input.name);
  }

  async importProjectZip(input: { zipPath: string; name?: string }): Promise<{ projectId: string }> {
    const archive = await readImportZip(this.importDir, input.zipPath, this.passwordFile);
    const extension = extname(input.zipPath);
    const name = input.name ?? basename(input.zipPath, extension).trim();
    if (!name || /[/\\\0\r\n]/.test(name)) {
      throw new OverleafMcpError('ZIP project name must be nonempty and cannot contain path separators or line breaks.', 'INVALID_ZIP');
    }
    return this.httpClient.importProjectZip(archive, name);
  }

  async uploadFile(input: {
    localPath: string;
    filePath: string;
    project?: string;
  }): Promise<{ filePath: string; fileId: string; createdFolders: string[] }> {
    const normalized = normalizeProjectPath(input.filePath);
    const file = await readImportFile(
      this.importDir,
      input.localPath,
      contentTypeForPath(input.localPath),
      'file',
      'INVALID_FILE',
      this.passwordFile
    );
    const project = await this.resolveProject(input.project);

    return this.enqueue(`project:${project.id}`, async () => {
      const payload = await this.realtimeClient.joinProject(project.id);
      const tree = flattenProjectTree(payload.rootFolder);

      if (tree.entities.some((entity) => entity.path === normalized) || tree.foldersByPath.has(normalized)) {
        throw new OverleafMcpError(
          `Path "${normalized}" already exists in project.`,
          'FILE_EXISTS'
        );
      }

      const parts = normalized.split('/');
      const fileName = parts.pop()!;
      let parentFolderId = tree.rootFolderId;
      const createdFolders: string[] = [];
      let currentPath = '';

      for (const segment of parts) {
        currentPath = currentPath ? `${currentPath}/${segment}` : segment;
        const existingId = tree.foldersByPath.get(currentPath);
        if (existingId) {
          parentFolderId = existingId;
        } else {
          if (tree.entities.some((entity) => entity.path === currentPath)) {
            throw new OverleafMcpError(
              `Cannot create folder "${currentPath}" because a file already exists there.`,
              'PATH_CONFLICT'
            );
          }
          const created = await this.httpClient.createFolder(project.id, segment, parentFolderId);
          tree.foldersByPath.set(currentPath, created._id);
          this.realtimeClient.registerCreatedFolder(project.id, parentFolderId, created);
          parentFolderId = created._id;
          createdFolders.push(currentPath);
        }
      }

      const uploaded = await this.httpClient.uploadFile(project.id, parentFolderId, fileName, file);
      this.realtimeClient.registerCreatedFile(project.id, parentFolderId, {
        _id: uploaded._id,
        name: fileName,
      });

      return {
        filePath: normalized,
        fileId: uploaded._id,
        createdFolders,
      };
    });
  }

  async setProjectSettings(input: {
    project?: string;
    compiler?: 'pdflatex' | 'xelatex' | 'lualatex' | 'latex';
    rootDocPath?: string;
  }): Promise<{ projectId: string; compiler?: string; rootDocPath?: string }> {
    const project = await this.resolveProject(input.project);
    const settings: { compiler?: string; rootDocId?: string } = {};

    if (input.compiler) settings.compiler = input.compiler;
    if (input.rootDocPath) {
      const payload = await this.realtimeClient.joinProject(project.id);
      const tree = flattenProjectTree(payload.rootFolder);
      const entity = resolveEntityPath(tree.entities, input.rootDocPath);
      if (entity.type !== 'doc') {
        throw new OverleafMcpError(
          `rootDocPath "${entity.path}" is not a text document.`,
          'INVALID_ROOT_DOC'
        );
      }
      settings.rootDocId = entity.id;
    }

    if (!settings.compiler && !settings.rootDocId) {
      throw new OverleafMcpError(
        'Specify compiler or rootDocPath.',
        'INVALID_SETTINGS'
      );
    }

    await this.httpClient.setProjectSettings(project.id, settings);
    return {
      projectId: project.id,
      compiler: settings.compiler,
      rootDocPath: input.rootDocPath,
    };
  }

  private async resolveEntityId(
    projectRef: string | undefined,
    entityId: string,
    entityType: 'doc' | 'file' | 'folder'
  ): Promise<{ project: ProjectSummary; id: string }> {
    const { project, tree } = await this.getProjectTree(projectRef);
    if (entityType === 'folder') {
      if ([...tree.foldersByPath.values()].includes(entityId)) {
        return { project, id: entityId };
      }
    } else {
      if (tree.entities.some((entity) => entity.id === entityId && entity.type === entityType)) {
        return { project, id: entityId };
      }
    }
    throw new OverleafMcpError(
      `${entityType} entity ID "${entityId}" was not found in project.`,
      'ENTITY_NOT_FOUND'
    );
  }

  async renameEntity(input: {
    project?: string;
    entityId: string;
    entityType: 'doc' | 'file' | 'folder';
    name: string;
  }): Promise<{ entityId: string; entityType: 'doc' | 'file' | 'folder'; name: string }> {
    const name = input.name.trim();
    if (!name) {
      throw new OverleafMcpError('Entity name cannot be empty.', 'INVALID_NAME');
    }
    const { project } = await this.resolveEntityId(input.project, input.entityId, input.entityType);
    await this.httpClient.renameEntity(project.id, input.entityType, input.entityId, name);
    return { entityId: input.entityId, entityType: input.entityType, name };
  }

  async deleteEntity(input: {
    project?: string;
    entityId: string;
    entityType: 'doc' | 'file' | 'folder';
    confirm: boolean;
  }): Promise<{ entityId: string; entityType: 'doc' | 'file' | 'folder'; deleted: true }> {
    if (input.confirm !== true) {
      throw new OverleafMcpError(
        'Set confirm: true to delete this entity.',
        'CONFIRMATION_REQUIRED'
      );
    }
    const { project } = await this.resolveEntityId(input.project, input.entityId, input.entityType);
    await this.httpClient.deleteEntity(project.id, input.entityType, input.entityId);
    return { entityId: input.entityId, entityType: input.entityType, deleted: true };
  }

  async renameProject(input: {
    projectId: string;
    name: string;
  }): Promise<{ projectId: string; name: string }> {
    const project = await this.resolveExactProjectId(input.projectId);
    const name = input.name.trim();
    if (!name) {
      throw new OverleafMcpError('Project name cannot be empty.', 'INVALID_NAME');
    }
    await this.httpClient.renameProject(project.id, name);
    return { projectId: project.id, name };
  }

  async trashProject(input: {
    projectId: string;
    confirm: boolean;
  }): Promise<{ projectId: string; trashed: true }> {
    if (input.confirm !== true) {
      throw new OverleafMcpError(
        'Set confirm: true to move this project to trash.',
        'CONFIRMATION_REQUIRED'
      );
    }
    const project = await this.resolveExactProjectId(input.projectId);
    await this.httpClient.trashProject(project.id);
    return { projectId: project.id, trashed: true };
  }

  async deleteProject(input: {
    projectId: string;
    confirm: boolean;
  }): Promise<{ projectId: string; deleted: true }> {
    if (input.confirm !== true) {
      throw new OverleafMcpError(
        'Set confirm: true to permanently delete this project.',
        'CONFIRMATION_REQUIRED'
      );
    }
    const project = await this.resolveExactProjectId(input.projectId);
    await this.httpClient.deleteProject(project.id);
    return { projectId: project.id, deleted: true };
  }

  async listFiles(input: { project?: string; extension?: string } = {}): Promise<{
    projectId: string;
    projectName: string;
    rootDocPath?: string;
    files: ProjectEntity[];
  }> {
    const { project, rootDocId, tree } = await this.getProjectTree(input.project);
    const ext = input.extension?.trim();
    const files = ext
      ? tree.entities.filter((e) => e.path.endsWith(ext))
      : tree.entities;
    const rootDocPath = rootDocId
      ? tree.entities.find((e) => e.id === rootDocId)?.path
      : undefined;

    return {
      projectId: project.id,
      projectName: project.name,
      rootDocPath,
      files,
    };
  }

  async statusSummary(input: { project?: string } = {}): Promise<{
    projectId: string;
    projectName: string;
    totalFiles: number;
    mainFile?: string;
    compiler?: string;
    sections: LatexSection[];
  }> {
    const { project, rootDocId, compiler, tree } = await this.getProjectTree(input.project);
    const mainEntity =
      (rootDocId ? tree.entities.find((e) => e.id === rootDocId && e.type === 'doc') : undefined) ??
      tree.entities.find((e) => e.type === 'doc' && e.path === 'main.tex') ??
      tree.entities.find((e) => e.type === 'doc' && e.path.endsWith('.tex'));

    let sections: LatexSection[] = [];
    if (mainEntity) {
      const doc = await this.realtimeClient.joinDoc(project.id, mainEntity.id);
      this.lastReadVersion.set(`${project.id}:${mainEntity.id}`, doc.version);
      sections = parseSections(doc.content);
    }

    return {
      projectId: project.id,
      projectName: project.name,
      totalFiles: tree.entities.length,
      mainFile: mainEntity?.path,
      compiler,
      sections,
    };
  }

  async readFile(input: { filePath: string; project?: string }): Promise<{
    filePath: string;
    content: string;
    version: number;
  }> {
    const { project, entity } = await this.resolveDocEntity(input.filePath, input.project);
    const key = `${project.id}:${entity.id}`;
    return this.enqueue(key, async () => {
      const doc = await this.realtimeClient.joinDoc(project.id, entity.id);
      this.lastReadVersion.set(key, doc.version);
      return {
        filePath: entity.path,
        content: doc.content,
        version: doc.version,
      };
    });
  }

  async getSections(input: { filePath: string; project?: string }): Promise<LatexSection[]> {
    const { content } = await this.readFile(input);
    return parseSections(content);
  }

  async getSectionContent(input: {
    filePath: string;
    sectionTitle: string;
    sectionIndex?: number;
    project?: string;
  }): Promise<{ filePath: string; content: string; version: number }> {
    const doc = await this.readFile({ filePath: input.filePath, project: input.project });
    return {
      filePath: doc.filePath,
      content: extractSectionContent(doc.content, input.sectionTitle, input.sectionIndex),
      version: doc.version,
    };
  }

  private async writeDocWithTransform(
    input: {
      filePath: string;
      project?: string;
      expectedVersion?: number;
      force?: boolean;
    },
    transform: (currentContent: string) => string
  ): Promise<{ filePath: string; fromVersion: number; toVersion: number }> {
    const { project, entity } = await this.resolveDocEntity(input.filePath, input.project);
    const key = `${project.id}:${entity.id}`;

    return this.enqueue(key, async () => {
      const live = await this.realtimeClient.joinDoc(project.id, entity.id);
      const baselineVersion = input.expectedVersion ?? this.lastReadVersion.get(key);

      if (!input.force && baselineVersion !== undefined && live.version !== baselineVersion) {
        throw new OverleafMcpError(
          `Document "${entity.path}" changed in Overleaf since last read (v${baselineVersion} -> v${live.version}). Re-read the file before writing, or pass force: true to overwrite.`,
          'CONFLICT_ERROR'
        );
      }

      const nextContent = transform(live.content);
      const ops = computeOtOps(live.content, nextContent);
      if (ops.length === 0) {
        this.lastReadVersion.set(key, live.version);
        return {
          filePath: entity.path,
          fromVersion: live.version,
          toVersion: live.version,
        };
      }

      const toVersion = await this.realtimeClient.applyOtUpdate(project.id, entity.id, {
        v: live.version,
        op: ops,
      });
      this.lastReadVersion.set(key, toVersion);
      return {
        filePath: entity.path,
        fromVersion: live.version,
        toVersion,
      };
    });
  }

  async writeFile(input: {
    filePath: string;
    content: string;
    project?: string;
    expectedVersion?: number;
    force?: boolean;
  }): Promise<{ filePath: string; fromVersion: number; toVersion: number }> {
    return this.writeDocWithTransform(input, () => input.content);
  }

  async writeSection(input: {
    filePath: string;
    sectionTitle: string;
    newContent: string;
    sectionIndex?: number;
    project?: string;
    expectedVersion?: number;
    force?: boolean;
  }): Promise<{ filePath: string; fromVersion: number; toVersion: number }> {
    return this.writeDocWithTransform(input, (current) =>
      replaceSectionContent(current, input.sectionTitle, input.newContent, input.sectionIndex)
    );
  }

  async createFile(input: {
    filePath: string;
    content?: string;
    project?: string;
  }): Promise<{ filePath: string; docId: string; createdFolders: string[] }> {
    const normalized = normalizeProjectPath(input.filePath);
    const project = await this.resolveProject(input.project);

    return this.enqueue(`project:${project.id}`, async () => {
      const payload = await this.realtimeClient.joinProject(project.id);
      const tree = flattenProjectTree(payload.rootFolder);

      if (tree.entities.some((e) => e.path === normalized)) {
        throw new OverleafMcpError(
          `File "${normalized}" already exists in project.`,
          'FILE_EXISTS'
        );
      }

      const parts = normalized.split('/');
      const fileName = parts.pop()!;
      let parentFolderId = tree.rootFolderId;
      const createdFolders: string[] = [];
      let currentPath = '';

      for (const segment of parts) {
        currentPath = currentPath ? `${currentPath}/${segment}` : segment;
        const existingId = tree.foldersByPath.get(currentPath);
        if (existingId) {
          parentFolderId = existingId;
        } else {
          const created = await this.httpClient.createFolder(project.id, segment, parentFolderId);
          tree.foldersByPath.set(currentPath, created._id);
          this.realtimeClient.registerCreatedFolder(project.id, parentFolderId, created);
          parentFolderId = created._id;
          createdFolders.push(currentPath);
        }
      }

      const createdDoc = await this.httpClient.createDoc(project.id, fileName, parentFolderId);
      this.realtimeClient.registerCreatedDoc(project.id, parentFolderId, createdDoc);
      const key = `${project.id}:${createdDoc._id}`;

      if (input.content && input.content.length > 0) {
        await this.enqueue(key, async () => {
          const live = await this.realtimeClient.joinDoc(project.id, createdDoc._id);
          const ops = computeOtOps(live.content, input.content!);
          if (ops.length > 0) {
            const nextVersion = await this.realtimeClient.applyOtUpdate(project.id, createdDoc._id, {
              v: live.version,
              op: ops,
            });
            this.lastReadVersion.set(key, nextVersion);
          } else {
            this.lastReadVersion.set(key, live.version);
          }
        });
      } else {
        this.lastReadVersion.set(key, 0);
      }

      return {
        filePath: normalized,
        docId: createdDoc._id,
        createdFolders,
      };
    });
  }

  async compileProject(input: {
    project?: string;
    rootDocPath?: string;
  } = {}): Promise<{ status: string; errors: string[]; warnings: string[]; logExcerpt: string }> {
    const project = await this.resolveProject(input.project);
    let rootDocId: string | undefined;
    let rootResourcePath: string | undefined;

    if (input.rootDocPath) {
      const payload = await this.realtimeClient.joinProject(project.id);
      const tree = flattenProjectTree(payload.rootFolder);
      const entity = resolveEntityPath(tree.entities, input.rootDocPath);
      if (entity.type !== 'doc') {
        throw new OverleafMcpError(
          `rootDocPath "${entity.path}" is not a text document.`,
          'INVALID_ROOT_DOC'
        );
      }
      rootDocId = entity.id;
      rootResourcePath = entity.path;
    }

    const compiled = await this.httpClient.compileProject(project.id, {
      rootDocId,
      rootResourcePath,
    });
    const { errors, logExcerpt } = extractLatexErrors(compiled.logText);
    const warnings = extractLatexWarnings(compiled.logText);
    return {
      status: compiled.status,
      errors,
      warnings,
      logExcerpt,
    };
  }

  async downloadPdf(input: {
    project?: string;
    rootDocPath?: string;
    localPath: string;
    overwrite?: boolean;
  }): Promise<{ localPath: string; size: number; pages?: number; status: string }> {
    const destination = await preparePdfDestination(
      input.localPath,
      this.importDir,
      this.passwordFile,
      input.overwrite === true
    );

    const project = await this.resolveProject(input.project);
    let rootDocId: string | undefined;
    let rootResourcePath: string | undefined;

    if (input.rootDocPath) {
      const payload = await this.realtimeClient.joinProject(project.id);
      const tree = flattenProjectTree(payload.rootFolder);
      const entity = resolveEntityPath(tree.entities, input.rootDocPath);
      if (entity.type !== 'doc') {
        throw new OverleafMcpError(
          `rootDocPath "${entity.path}" is not a text document.`,
          'INVALID_ROOT_DOC'
        );
      }
      rootDocId = entity.id;
      rootResourcePath = entity.path;
    }

    const compiled = await this.httpClient.compileProject(project.id, {
      rootDocId,
      rootResourcePath,
    });
    const pdf = compiled.outputFiles.find(
      (file) => file.type === 'pdf' || file.path.toLowerCase().endsWith('.pdf')
    );
    if (!pdf?.url) {
      throw new OverleafMcpError(
        `Overleaf compile did not produce a downloadable PDF (status: ${compiled.status}).`,
        'PDF_NOT_FOUND'
      );
    }

    const bytes = await this.httpClient.downloadCompileOutput(pdf.url);
    await mkdir(dirname(destination.resolvedPath), { recursive: true });
    await writeLocalFile(destination.resolvedPath, bytes);

    return {
      localPath: destination.resolvedPath,
      size: bytes.byteLength,
      pages: countPdfPages(bytes),
      status: compiled.status,
    };
  }
}
