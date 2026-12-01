import { open, unlink, realpath, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

export class ProjectLeaseError extends Error {
  constructor(lockPath: string, owner: string) {
    super(`Project lock already exists at ${lockPath}. ${owner} If the owner has exited, verify Unity tests have finished before removing this lock.`);
    this.name = 'ProjectLeaseError';
  }
}

async function describeOwner(lockPath: string): Promise<string> {
  try {
    const { pid } = JSON.parse(await readFile(lockPath, 'utf8'));
    if (Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return `Recorded PID ${pid} is no longer running.`;
        return `Could not verify recorded PID ${pid}.`;
      }
      return `Recorded PID ${pid} is running. Check the owning process.`;
    }
  } catch { /* A newly acquired lock may not yet have metadata. */ }
  return 'Could not identify the owner.';
}

/** Fail closed across devteam processes targeting the same canonical project. */
export async function acquireProjectLease(root: string): Promise<() => Promise<void>> {
  const canonical = await realpath(root);
  const id = createHash('sha256').update(canonical).digest('hex').slice(0, 24);
  const lockPath = path.join(tmpdir(), `devteam-${id}.lock`);
  let handle;
  try { handle = await open(lockPath, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new ProjectLeaseError(lockPath, await describeOwner(lockPath));
  }
  try { await handle.writeFile(JSON.stringify({ pid: process.pid, project: canonical })); }
  catch (error) { await handle.close(); await unlink(lockPath); throw error; }
  return async () => { await handle.close(); await unlink(lockPath); };
}
