import { tool } from '@openai/agents';
import { z } from 'zod';
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Approve } from '../utils/approval.js';
import { Mutex } from '../utils/mutex.js';

export const MAX_FILE_BYTES = 256 * 1024;
const MAX_ENTRIES = 200;
const MAX_VISITED = 3000;
const MAX_SEARCH_BYTES = 4 * 1024 * 1024;
const MAX_MATCHES = 100;
const excluded = new Set(['library', 'temp', 'logs', 'obj', 'bin', 'build', 'builds', 'node_modules', 'usersettings']);
const writableExtensions = new Set(['.cs', '.shader', '.hlsl', '.cginc', '.compute', '.txt', '.md', '.json', '.asmdef', '.asmref', '.uss', '.uxml', '.inputactions']);
const readableExtensions = new Set([...writableExtensions, '.unity', '.prefab', '.asset', '.meta', '.yaml', '.yml', '.xml', '.csv', '.rsp']);

export class FilePolicyError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'FilePolicyError'; }
}
export type FileResult<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };
export interface ToolEvidence {
  tool: string;
  target: string;
  outcome: 'succeeded' | 'failed';
  detail: string;
  mutation?: boolean;
  approved?: boolean;
  snapshot?: unknown;
}

export class ProjectFilesystem {
  private mutationBlock?: string;
  private constructor(
    readonly root: string,
    private readonly approve: Approve,
    private readonly mutex: Mutex,
    private readonly onEvidence: (event: ToolEvidence) => void,
    private readonly readOnly: boolean,
  ) {}

  setMutationBlock(reason?: string): void { this.mutationBlock = reason; }

  static async create(
    root: string,
    options: { approve?: Approve; mutex?: Mutex; onEvidence?: (event: ToolEvidence) => void; readOnly?: boolean } = {},
  ): Promise<ProjectFilesystem> {
    if (!path.isAbsolute(root)) throw new FilePolicyError('INVALID_ROOT', 'Project root must be absolute.');
    const canonical = await realpath(root);
    if (!(await lstat(canonical)).isDirectory()) throw new FilePolicyError('INVALID_ROOT', 'Project root must be a directory.');
    return new ProjectFilesystem(canonical, options.approve ?? (async () => false), options.mutex ?? new Mutex(), options.onEvidence ?? (() => {}), options.readOnly ?? false);
  }

  private validate(relative: string, write = false): string {
    if (relative.includes('\\') || relative.includes('\0') || path.isAbsolute(relative) || /^[a-z]:/i.test(relative)) {
      throw new FilePolicyError('PATH_DENIED', 'Use a relative project path with forward slashes.');
    }
    const parts = relative.split('/').filter(p => p && p !== '.');
    if (parts.some(part => part === '..' || part.startsWith('.') || excluded.has(part.toLowerCase()) || /(?:secret|credential|password|token|private.?key|keystore)/i.test(part))) {
      throw new FilePolicyError('PATH_DENIED', 'Traversal, generated directories and sensitive paths are denied.');
    }
    const normalized = parts.join('/');
    if (parts.length && !['assets', 'packages', 'projectsettings'].includes(parts[0]!.toLowerCase())) {
      throw new FilePolicyError('PATH_DENIED', 'Only Unity Assets and approved project metadata are accessible.');
    }
    if (parts[0]?.toLowerCase() === 'projectsettings' && parts.length > 1 && normalized.toLowerCase() !== 'projectsettings/projectversion.txt') {
      throw new FilePolicyError('PROTECTED', 'Project settings are protected.');
    }
    if (write && (this.readOnly || parts[0]?.toLowerCase() !== 'assets' || parts.length < 2)) {
      throw new FilePolicyError('READ_ONLY', 'Writes are allowed only under Assets in development mode.');
    }
    if (write && this.mutationBlock) throw new FilePolicyError('RESOURCE_BUSY', this.mutationBlock);
    return normalized;
  }

  /** Reject every symlink, including internal ones. Validate missing ancestors too. */
  async resolvePath(relative: string, write = false): Promise<string> {
    const normalized = this.validate(relative, write);
    const rootInfo = await lstat(this.root);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || await realpath(this.root) !== this.root) {
      throw new FilePolicyError('ROOT_CHANGED', 'The configured project root changed; restart after inspecting it.');
    }
    let target = this.root;
    for (const part of normalized.split('/').filter(Boolean)) {
      target = path.join(target, part);
      try {
        const info = await lstat(target);
        if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1)) {
          throw new FilePolicyError('LINK_DENIED', 'Symbolic links and multiply linked files are denied.');
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return target;
  }

  private async result<T>(name: string, target: string, action: () => Promise<T>): Promise<FileResult<T>> {
    return this.mutex.run(async () => {
      try {
        const data = await action();
        this.onEvidence({ tool: name, target, mutation: name === 'write_file' || name === 'create_directory', outcome: 'succeeded', detail: 'Operation completed.' });
        return { ok: true, data };
      } catch (error) {
        const code = error instanceof FilePolicyError ? error.code : (error as NodeJS.ErrnoException).code ?? 'IO_ERROR';
        const message = error instanceof FilePolicyError ? error.message : code === 'ENOENT' ? 'Path not found. Use find_prefab or list_project_files to resolve it.' : 'Filesystem operation failed. Check the relative path and permissions.';
        this.onEvidence({ tool: name, target, outcome: 'failed', detail: code + ': ' + message });
        return { ok: false, error: { code, message } };
      }
    });
  }

  private async readText(relative: string): Promise<string> {
    const target = await this.resolvePath(relative);
    if (!readableExtensions.has(path.extname(target).toLowerCase())) throw new FilePolicyError('FILE_TYPE_DENIED', 'Only supported text files can be read.');
    const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink > 1) throw new FilePolicyError('FILE_TYPE_DENIED', 'Only regular, singly linked files can be read.');
      if (info.size > MAX_FILE_BYTES) throw new FilePolicyError('TOO_LARGE', 'File exceeds 256 KiB. Use prefab/scene inspection, read_file_range or search_file_content.');
      // Fixed buffer also bounds concurrent file growth.
      const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_FILE_BYTES) throw new FilePolicyError('TOO_LARGE', 'File exceeds 256 KiB. Use prefab/scene inspection, read_file_range or search_file_content.');
      const text = buffer.subarray(0, bytesRead).toString('utf8');
      if (text.includes('\0')) throw new FilePolicyError('BINARY_FILE', 'Binary file content is denied.');
      return text;
    } finally { await handle.close(); }
  }

  inspectFile(file: string, operation: 'get_file_info' | 'read_file_range' | 'search_file_content', offset = 0, length = 4096, query = '') {
    return this.result(operation, file, async () => {
      const target = await this.resolvePath(file);
      if (!readableExtensions.has(path.extname(target).toLowerCase())) throw new FilePolicyError('FILE_TYPE_DENIED', 'Unsupported file type.');
      const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink !== 1) throw new FilePolicyError('FILE_TYPE_DENIED','Expected a regular singly linked file.');
        if (operation === 'get_file_info') return {path:file, bytes:info.size};
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > 16384) throw new FilePolicyError('INVALID_RANGE','Use a byte offset and up to 16384 bytes.');
        const buffer = Buffer.alloc(operation === 'search_file_content' ? MAX_FILE_BYTES : length);
        const {bytesRead} = await handle.read(buffer,0,buffer.length,offset);
        const bytes = buffer.subarray(0,bytesRead);
        if (bytes.includes(0)) throw new FilePolicyError('BINARY_FILE','Binary file content denied.');
        const nextOffset = offset + bytesRead < info.size ? offset + bytesRead : null;
        if (operation === 'read_file_range') return {path:file, offset, nextOffset, content:bytes.toString()};
        if (!query || query.length > 200) throw new FilePolicyError('INVALID_QUERY','Provide up to 200 characters.');
        const needle = Buffer.from(query);
        const matches: number[] = [];
        let index = bytes.indexOf(needle);
        while (index >= 0 && matches.length < 50) {
          matches.push(offset + index);
          index = bytes.indexOf(needle,index + needle.length);
        }
        return {path:file, byteOffsets:matches, nextOffset:index >= 0 ? offset + index : nextOffset === null ? null : nextOffset - needle.length + 1};
      } finally { await handle.close(); }
    });
  }

  listProjectFiles(directory: string) {
    return this.result('list_project_files', directory, async () => {
      const target = await this.resolvePath(directory);
      const entries: Array<{ name: string; type: 'directory' | 'file' }> = [];
      let visited = 0;
      let truncated = false;
      const iterator = await opendir(target);
      for await (const entry of iterator) {
        if (++visited > MAX_VISITED || entries.length >= MAX_ENTRIES) { truncated = true; break; }
        if (!entry.isFile() && !entry.isDirectory()) continue;
        try { await this.resolvePath(path.posix.join(directory, entry.name)); } catch { continue; }
        entries.push({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' });
      }
      return { directory, entries, truncated };
    });
  }

  readAssetMetadata(asset: string) {
    if (!asset.startsWith("Assets/")) throw new FilePolicyError("PATH_DENIED", "Expected an Assets/ path.");
    return this.readText(asset + ".meta");
  }

  readFile(file: string) {
    return this.result('read_file', file, async () => ({ path: file, content: await this.readText(file) }));
  }

  writeFile(file: string, content: string) {
    return this.result('write_file', file, async () => {
      if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new FilePolicyError('TOO_LARGE', 'Content exceeds the 256 KiB limit.');
      if (content.includes('\0') || !writableExtensions.has(path.extname(file).toLowerCase())) {
        throw new FilePolicyError('FILE_TYPE_DENIED', 'Write scripts and supported text assets only; use Unity tools for scenes, prefabs and metadata.');
      }
      const target = await this.resolvePath(file, true);
      let before: string | undefined;
      try { before = await this.readText(file); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const hash = createHash('sha256').update(content).digest('hex');
      const approved = await this.approve({
        operation: before === undefined ? 'Create file' : 'Overwrite file', target: file,
        details: `Proposed SHA-256: ${hash}\nPrevious content:\n${(before ?? '(new file)').slice(0, 10000)}\nProposed content:\n${content.slice(0, 16000)}\n${content.length > 16000 ? '(preview truncated; deny if more review is needed)' : ''}`,
      });
      if (!approved) throw new FilePolicyError('APPROVAL_DENIED', 'The human did not approve this write.');
      await this.resolvePath(file, true);
      const flags = constants.O_NOFOLLOW | (before === undefined ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL : constants.O_RDWR);
      const handle = await open(target, flags, 0o644);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink > 1) throw new FilePolicyError('LINK_DENIED', 'Write target must be a regular, singly linked file.');
        if (before !== undefined) {
          if (info.size > MAX_FILE_BYTES || await handle.readFile('utf8') !== before) {
            throw new FilePolicyError('CHANGED_DURING_APPROVAL', 'File changed during approval. Read it again before retrying.');
          }
        }
        await handle.truncate(0);
        const buffer = Buffer.from(content);
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, offset);
          if (!bytesWritten) throw new FilePolicyError('IO_ERROR', 'File write made no progress.');
          offset += bytesWritten;
        }
        await handle.sync();
      } finally { await handle.close(); }
      return { path: file, bytes: Buffer.byteLength(content), overwritten: before !== undefined, sha256: hash };
    });
  }

  createDirectory(directory: string) {
    return this.result('create_directory', directory, async () => {
      const target = await this.resolvePath(directory, true);
      if (!await this.approve({ operation: 'Create directory', target: directory, details: 'Create this directory and missing parents under Assets.' })) {
        throw new FilePolicyError('APPROVAL_DENIED', 'The human did not approve directory creation.');
      }
      await this.resolvePath(directory, true);
      await mkdir(target, { recursive: true });
      return { directory };
    });
  }

  searchProjectFiles(directory: string, query: string) {
    return this.result('search_project_files', directory, async () => {
      if (!query || query.length > 200) throw new FilePolicyError('INVALID_QUERY', 'Provide a literal query between 1 and 200 characters.');
      await this.resolvePath(directory);
      const matches: Array<{ path: string; line: number; text: string }> = [];
      let visited = 0;
      let bytes = 0;
      let truncated = false;
      const walk = async (relative: string): Promise<void> => {
        const target = await this.resolvePath(relative);
        const iterator = await opendir(target);
        for await (const entry of iterator) {
          if (++visited > MAX_VISITED || matches.length >= MAX_MATCHES || bytes >= MAX_SEARCH_BYTES) { truncated = true; return; }
          if (entry.isSymbolicLink()) continue;
          const child = path.posix.join(relative, entry.name);
          try { await this.resolvePath(child); } catch { continue; }
          if (entry.isDirectory()) {
            await walk(child);
            if (truncated) return;
          } else if (entry.isFile()) {
            let text: string;
            try { text = await this.readText(child); } catch { continue; }
            bytes += Buffer.byteLength(text);
            const lines = text.split('\n');
            for (const [index, line] of lines.entries()) {
              if (line.includes(query)) matches.push({ path: child, line: index + 1, text: line.slice(0, 300) });
              if (matches.length >= MAX_MATCHES) { truncated = true; return; }
            }
          }
        }
      };
      await walk(directory);
      return { matches, truncated, visited, bytesScanned: bytes };
    });
  }
}

export function createFilesystemTools(filesystem: ProjectFilesystem, writable: boolean) {
  const listProjectFiles = tool({ name: 'list_project_files', description: 'List at most 200 accessible Unity project entries. Use an empty directory for the root.', parameters: z.object({ directory: z.string().max(512) }), execute: ({ directory }) => filesystem.listProjectFiles(directory) });
  const readFile = tool({ name: 'read_file', description: 'Read a supported project text file, up to 256 KiB.', parameters: z.object({ path: z.string().max(512) }), execute: async ({ path }) => {
    const result = await filesystem.readFile(path);
    if (!result.ok || result.data.content.length <= 12000) return result;
    return {ok:true,data:{path,content:result.data.content.slice(0,12000),truncated:true,suggestion:'Use read_file_range for additional bytes or semantic Unity inspection.'}};
  } });
  const searchProjectFiles = tool({ name: 'search_project_files', description: 'Bounded literal content search; excludes generated and sensitive paths.', parameters: z.object({ directory: z.string().max(512), query: z.string().min(1).max(200) }), execute: ({ directory, query }) => filesystem.searchProjectFiles(directory, query) });
  const writeFile = tool({ name: 'write_file', description: 'Propose writing a supported text asset under Assets. The host asks the human before every create/overwrite. Parent directory must exist.', parameters: z.object({ path: z.string().max(512), content: z.string().max(MAX_FILE_BYTES) }), execute: ({ path, content }) => filesystem.writeFile(path, content) });
  const createDirectory = tool({ name: 'create_directory', description: 'Propose creating a directory under Assets; human approval is required.', parameters: z.object({ directory: z.string().max(512) }), execute: ({ directory }) => filesystem.createDirectory(directory) });
  const pathInput = z.string().max(512);
  const offset = z.number().int().nonnegative();
  const extra = [
    tool({name:'get_file_info',description:'Get byte size without reading contents.',parameters:z.object({path:pathInput}),execute:a=>filesystem.inspectFile(a.path,'get_file_info')}),
    tool({name:'read_file_range',description:'Read a bounded UTF-8 byte window.',parameters:z.object({path:pathInput,offset,length:z.number().int().min(1).max(16384)}),execute:a=>filesystem.inspectFile(a.path,'read_file_range',a.offset,a.length)}),
    tool({name:'search_file_content',description:'Search a bounded file window and return byte offsets and continuation.',parameters:z.object({path:pathInput,offset,query:z.string().min(1).max(200)}),execute:a=>filesystem.inspectFile(a.path,'search_file_content',a.offset,4096,a.query)}),
  ];
  return { read: [listProjectFiles, readFile, searchProjectFiles,...extra], write: writable ? [writeFile, createDirectory] : [] };
}
