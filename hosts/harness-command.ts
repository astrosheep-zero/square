export interface CommandResult { status: number; stdout: string; stderr: string; }

export function requireSuccess(host: string, result: CommandResult, operation: string, allowMissing = false): void {
  if (result.status === 0 || (allowMissing && /not configured|not installed|not found/i.test(result.stderr))) return;
  throw new Error(`${host} ${operation} failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`}`);
}
