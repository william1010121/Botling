// Core stdout carries the protocol in headless mode. Diagnostics go to stderr.
export function logCore(line: string): void {
  process.stderr.write(`[core] ${line}\n`);
}
