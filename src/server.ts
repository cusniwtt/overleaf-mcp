import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { maskSecrets } from './errors.js';
import type { OverleafService } from './overleaf/service.js';

const projectArg = z.string().min(1).optional();
const expectedVersionArg = z.number().int().nonnegative().optional();
const forceArg = z.boolean().optional();

const projectNameArg = z.string().trim().min(1);
const createProjectSchema = z.object({ name: projectNameArg });
const importProjectZipSchema = z.object({
  zipPath: z.string().min(1),
  name: projectNameArg.optional(),
});

const listFilesSchema = z.object({
  project: projectArg,
  extension: z.string().optional(),
});

const statusSummarySchema = z.object({
  project: projectArg,
});

const readFileSchema = z.object({
  filePath: z.string().min(1),
  project: projectArg,
});

const getSectionsSchema = z.object({
  filePath: z.string().min(1),
  project: projectArg,
});

const getSectionContentSchema = z.object({
  filePath: z.string().min(1),
  sectionTitle: z.string().min(1),
  sectionIndex: z.number().int().nonnegative().optional(),
  project: projectArg,
});

const writeFileSchema = z.object({
  filePath: z.string().min(1),
  content: z.string(),
  project: projectArg,
  expectedVersion: expectedVersionArg,
  force: forceArg,
});

const writeSectionSchema = z.object({
  filePath: z.string().min(1),
  sectionTitle: z.string().min(1),
  newContent: z.string(),
  sectionIndex: z.number().int().nonnegative().optional(),
  project: projectArg,
  expectedVersion: expectedVersionArg,
  force: forceArg,
});

const createFileSchema = z.object({
  filePath: z.string().min(1),
  content: z.string().optional(),
  project: projectArg,
});

const uploadFileSchema = z.object({
  localPath: z.string().min(1),
  filePath: z.string().min(1),
  project: projectArg,
});

const compileProjectSchema = z.object({
  project: projectArg,
  rootDocPath: z.string().min(1).optional(),
});

const downloadPdfSchema = z.object({
  project: projectArg,
  rootDocPath: z.string().min(1).optional(),
  localPath: z.string().min(1),
  overwrite: z.boolean().optional(),
});

const setProjectSettingsSchema = z.object({
  project: projectArg,
  compiler: z.enum(['pdflatex', 'xelatex', 'lualatex', 'latex']).optional(),
  rootDocPath: z.string().min(1).optional(),
});

const renameEntitySchema = z.object({
  project: projectArg,
  entityId: z.string().min(1),
  entityType: z.enum(['doc', 'file', 'folder']),
  name: z.string().min(1),
});

const deleteEntitySchema = z.object({
  project: projectArg,
  entityId: z.string().min(1),
  entityType: z.enum(['doc', 'file', 'folder']),
  confirm: z.boolean(),
});

const renameProjectSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1),
});

const trashProjectSchema = z.object({
  projectId: z.string().min(1),
  confirm: z.boolean(),
});

const deleteProjectSchema = z.object({
  projectId: z.string().min(1),
  confirm: z.boolean(),
});

const TOOL_DEFINITIONS = [
  {
    name: 'list_projects',
    description: 'List accessible Overleaf Community Edition projects.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'create_project',
    description: 'Create a standalone blank Overleaf CE project with a starter main.tex. Returns the new project ID.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name of the new project.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'import_project_zip',
    description:
      'Upload a local ZIP as a new Overleaf CE project. OVERLEAF_IMPORT_DIR is optional; without it, zipPath must be absolute and pass local-file security checks. Returns the new project ID.',
    inputSchema: {
      type: 'object',
      properties: {
        zipPath: {
          type: 'string',
          description:
            'ZIP path. If OVERLEAF_IMPORT_DIR is set, path must resolve inside it; otherwise use an absolute path. Resolved source must end in .zip; direct paths also pass sensitive-path checks.',
        },
        name: { type: 'string', description: 'Optional project name; defaults to the ZIP filename without its extension.' },
      },
      required: ['zipPath'],
    },
  },
  {
    name: 'list_files',
    description: 'List files and documents in an Overleaf project.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project ID or exact name (optional if OVERLEAF_DEFAULT_PROJECT is set).',
        },
        extension: {
          type: 'string',
          description: 'Optional filename suffix filter (e.g., ".tex" or ".bib").',
        },
      },
    },
  },
  {
    name: 'status_summary',
    description: 'Get a project overview including file count, root/main LaTeX file, compiler, and section outline.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project ID or exact name (optional if OVERLEAF_DEFAULT_PROJECT is set).',
        },
      },
    },
  },
  {
    name: 'read_file',
    description:
      'Read a UTF-8 text document from an Overleaf project (rejects binary files) and record its live version.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Project-relative POSIX path (e.g., "main.tex" or "sections/intro.tex").',
        },
        project: {
          type: 'string',
          description: 'Project ID or exact name (optional if OVERLEAF_DEFAULT_PROJECT is set).',
        },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'get_sections',
    description: 'Parse LaTeX sectioning commands (part, chapter, section, subsection, subsubsection) from a document.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Project-relative path to the LaTeX document.',
        },
        project: {
          type: 'string',
          description: 'Project ID or exact name (optional if OVERLEAF_DEFAULT_PROJECT is set).',
        },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'get_section_content',
    description:
      'Extract a named LaTeX section including its heading line through just before the next equal/higher-level heading.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Project-relative path to the LaTeX document.',
        },
        sectionTitle: {
          type: 'string',
          description: 'Exact LaTeX title inside the heading braces.',
        },
        sectionIndex: {
          type: 'number',
          description: 'Optional UTF-16 character index from get_sections to disambiguate duplicate titles.',
        },
        project: {
          type: 'string',
          description: 'Project ID or exact name (optional if OVERLEAF_DEFAULT_PROJECT is set).',
        },
      },
      required: ['filePath', 'sectionTitle'],
    },
  },
  {
    name: 'write_file',
    description:
      'Replace an entire text document in Overleaf via OT update. Rejects if Overleaf changed since last read unless force: true.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Project-relative path to the text document.',
        },
        content: {
          type: 'string',
          description: 'Complete new UTF-8 file content.',
        },
        project: {
          type: 'string',
          description: 'Project ID or exact name (optional if OVERLEAF_DEFAULT_PROJECT is set).',
        },
        expectedVersion: {
          type: 'number',
          description: 'Optional document version to assert against live Overleaf state.',
        },
        force: {
          type: 'boolean',
          description: 'Set true to bypass stale-read version conflict check.',
        },
      },
      required: ['filePath', 'content'],
    },
  },
  {
    name: 'write_section',
    description:
      'Replace a targeted LaTeX section via OT update. newContent MUST include the section heading line (e.g., "\\section{Intro}\\n..."). Rejects on stale reads unless force: true.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Project-relative path to the LaTeX document.',
        },
        sectionTitle: {
          type: 'string',
          description: 'Exact LaTeX title of the section to replace.',
        },
        newContent: {
          type: 'string',
          description: 'Replacement content including the section heading line.',
        },
        sectionIndex: {
          type: 'number',
          description: 'Optional UTF-16 character index from get_sections to disambiguate duplicate titles.',
        },
        project: {
          type: 'string',
          description: 'Project ID or exact name (optional if OVERLEAF_DEFAULT_PROJECT is set).',
        },
        expectedVersion: {
          type: 'number',
          description: 'Optional document version to assert against live Overleaf state.',
        },
        force: {
          type: 'boolean',
          description: 'Set true to bypass stale-read version conflict check.',
        },
      },
      required: ['filePath', 'sectionTitle', 'newContent'],
    },
  },
  {
    name: 'create_file',
    description: 'Create a new text document (and any missing parent folders) in an Overleaf project.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Project-relative path for the new document (e.g., "sections/related.tex").',
        },
        content: {
          type: 'string',
          description: 'Optional initial UTF-8 content to populate after creation.',
        },
        project: {
          type: 'string',
          description: 'Project ID or exact name (optional if OVERLEAF_DEFAULT_PROJECT is set).',
        },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'upload_file',
    description:
      'Upload a local file into an Overleaf project. OVERLEAF_IMPORT_DIR is optional; without it, localPath must be absolute and pass sensitive-path and report-asset extension checks.',
    inputSchema: {
      type: 'object',
      properties: {
        localPath: {
          type: 'string',
          description:
            'Local source path. If OVERLEAF_IMPORT_DIR is set, path must resolve inside it; otherwise use an absolute path with an allowed report-asset extension.',
        },
        filePath: {
          type: 'string',
          description: 'Project-relative destination path, such as "images/figure.png". Missing folders are created.',
        },
        project: {
          type: 'string',
          description: 'Project ID or exact name (optional if OVERLEAF_DEFAULT_PROJECT is set).',
        },
      },
      required: ['localPath', 'filePath'],
    },
  },
  {
    name: 'compile_project',
    description: 'Trigger a remote LaTeX compile and return status, concise errors/warnings, and a log excerpt.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project ID or exact name (optional if OVERLEAF_DEFAULT_PROJECT is set).',
        },
        rootDocPath: {
          type: 'string',
          description: 'Optional project-relative path to the root .tex document to compile.',
        },
      },
    },
  },
  {
    name: 'download_pdf',
    description:
      'Compile an Overleaf project and save the generated PDF to a local absolute .pdf path. Refuses to overwrite unless overwrite: true and applies source/output security guards.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project ID or exact name (optional if OVERLEAF_DEFAULT_PROJECT is set).',
        },
        rootDocPath: {
          type: 'string',
          description: 'Optional project-relative path to the root .tex document.',
        },
        localPath: {
          type: 'string',
          description: 'Absolute local destination ending in .pdf.',
        },
        overwrite: {
          type: 'boolean',
          description: 'Set true to replace an existing PDF at localPath.',
        },
      },
      required: ['localPath'],
    },
  },
  {
    name: 'set_project_settings',
    description:
      'Set the persistent LaTeX compiler and/or main document for an Overleaf project.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project ID or exact name (optional if OVERLEAF_DEFAULT_PROJECT is set).',
        },
        compiler: {
          type: 'string',
          enum: ['pdflatex', 'xelatex', 'lualatex', 'latex'],
          description: 'Persistent Overleaf compiler.',
        },
        rootDocPath: {
          type: 'string',
          description: 'Project-relative main .tex document path.',
        },
      },
    },
  },
  {
    name: 'rename_entity',
    description: 'Rename a file, document, or folder by exact entity ID.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project ID or exact name (optional if OVERLEAF_DEFAULT_PROJECT is set).' },
        entityId: { type: 'string', description: 'Exact Overleaf entity ID.' },
        entityType: { type: 'string', enum: ['doc', 'file', 'folder'] },
        name: { type: 'string', description: 'New exact name.' },
      },
      required: ['entityId', 'entityType', 'name'],
    },
  },
  {
    name: 'delete_entity',
    description:
      'Delete a file, document, or folder by exact entity ID. Use only when the user asks; confirm must be true.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project ID or exact name (optional if OVERLEAF_DEFAULT_PROJECT is set).' },
        entityId: { type: 'string', description: 'Exact Overleaf entity ID.' },
        entityType: { type: 'string', enum: ['doc', 'file', 'folder'] },
        confirm: { type: 'boolean', description: 'Must be true to perform deletion.' },
      },
      required: ['entityId', 'entityType', 'confirm'],
    },
  },
  {
    name: 'rename_project',
    description: 'Rename a project by exact project ID.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Exact Overleaf project ID.' },
        name: { type: 'string', description: 'New exact project name.' },
      },
      required: ['projectId', 'name'],
    },
  },
  {
    name: 'trash_project',
    description:
      'Move a project to Overleaf trash by exact project ID. Prefer this over permanent deletion. Use only when the user asks; confirm must be true.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Exact Overleaf project ID.' },
        confirm: { type: 'boolean', description: 'Must be true to move the project to trash.' },
      },
      required: ['projectId', 'confirm'],
    },
  },
  {
    name: 'delete_project',
    description:
      'Permanently delete a project by exact project ID. Use only when the user explicitly asks; confirm must be true.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Exact Overleaf project ID.' },
        confirm: { type: 'boolean', description: 'Must be true to permanently delete.' },
      },
      required: ['projectId', 'confirm'],
    },
  },
];

function jsonTextResult(payload: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

/**
 * Creates and wires an MCP Server instance backed by `OverleafService`.
 */
export function createMcpServer(
  service: OverleafService,
  secretsToMask: string[] = []
): Server {
  const server = new Server(
    {
      name: 'overleaf-ce-mcp',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFINITIONS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const { name, arguments: rawArgs } = request.params;
      const args = rawArgs ?? {};

      switch (name) {
        case 'list_projects':
          return jsonTextResult(await service.listProjects());

        case 'create_project':
          return jsonTextResult(await service.createProject(createProjectSchema.parse(args)));

        case 'import_project_zip':
          return jsonTextResult(await service.importProjectZip(importProjectZipSchema.parse(args)));

        case 'list_files':
          return jsonTextResult(await service.listFiles(listFilesSchema.parse(args)));

        case 'status_summary':
          return jsonTextResult(await service.statusSummary(statusSummarySchema.parse(args)));

        case 'read_file':
          return jsonTextResult(await service.readFile(readFileSchema.parse(args)));

        case 'get_sections':
          return jsonTextResult(await service.getSections(getSectionsSchema.parse(args)));

        case 'get_section_content':
          return jsonTextResult(
            await service.getSectionContent(getSectionContentSchema.parse(args))
          );

        case 'write_file':
          return jsonTextResult(await service.writeFile(writeFileSchema.parse(args)));

        case 'write_section':
          return jsonTextResult(await service.writeSection(writeSectionSchema.parse(args)));

        case 'create_file':
          return jsonTextResult(await service.createFile(createFileSchema.parse(args)));

        case 'upload_file':
          return jsonTextResult(await service.uploadFile(uploadFileSchema.parse(args)));

        case 'compile_project':
          return jsonTextResult(await service.compileProject(compileProjectSchema.parse(args)));

        case 'download_pdf':
          return jsonTextResult(await service.downloadPdf(downloadPdfSchema.parse(args)));

        case 'set_project_settings':
          return jsonTextResult(await service.setProjectSettings(setProjectSettingsSchema.parse(args)));

        case 'rename_entity':
          return jsonTextResult(await service.renameEntity(renameEntitySchema.parse(args)));

        case 'delete_entity':
          return jsonTextResult(await service.deleteEntity(deleteEntitySchema.parse(args)));

        case 'rename_project':
          return jsonTextResult(await service.renameProject(renameProjectSchema.parse(args)));

        case 'trash_project':
          return jsonTextResult(await service.trashProject(trashProjectSchema.parse(args)));

        case 'delete_project':
          return jsonTextResult(await service.deleteProject(deleteProjectSchema.parse(args)));

        default:
          throw new Error(`Unknown tool: ${name}`);
      }
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      return {
        content: [
          {
            type: 'text' as const,
            text: `Error: ${maskSecrets(rawMessage, secretsToMask)}`,
          },
        ],
        isError: true,
      };
    }
  });

  return server;
}

export interface ShutdownHandlersOptions {
  stdin: NodeJS.EventEmitter;
  proc: NodeJS.EventEmitter;
  onClose: () => void;
  closeServer: () => Promise<void>;
  exit: (code: number) => void;
}

/**
 * Registers idempotent shutdown listeners on signals and stdin EOF so open
 * WebSockets cannot keep the stdio MCP process alive after client disconnect.
 */
export function attachShutdownHandlers(opts: ShutdownHandlersOptions): () => Promise<void> {
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      opts.onClose();
      await opts.closeServer();
    } finally {
      opts.exit(0);
    }
  };

  opts.proc.once('SIGINT', () => {
    void shutdown();
  });
  opts.proc.once('SIGTERM', () => {
    void shutdown();
  });
  opts.stdin.once('end', () => {
    void shutdown();
  });
  opts.stdin.once('close', () => {
    void shutdown();
  });

  return shutdown;
}
