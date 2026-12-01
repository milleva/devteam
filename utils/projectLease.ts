import { open, unlink, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** Fail closed across devteam processes targeting the same canonical project. */
export async function acquireProjectLease(root: string): Promise<() => Promise<void>> {
  const canonical = await realpath(root);
  const id = createHash('sha256').update(canonical).digest('hex').slice(0, 24);
  const lockPath = path.join(tmpdir(), `devteam-${id}.lock`);
  let handle;
  try { handle = await open(lockPath, 'wx', 0o600); }
  catch { throw new Error('Project is already reserved by another devteam process, or its temporary lock needs manual recovery.'); }
  try { await handle.writeFile(JSON.stringify({ pid: process.pid, project: canonical })); }
  catch (error) { await handle.close(); await unlink(lockPath); throw error; }
  return async () => { await handle.close(); await unlink(lockPath); };
}
