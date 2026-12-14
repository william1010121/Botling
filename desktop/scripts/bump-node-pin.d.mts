export const NODE_MAJOR: number;
export const PIN_TARGETS: readonly string[];
export const DIST: string;
export const RELEASE_KEYRING: string;
export interface NodePin { version: string; checked: string; targets: Record<string, { file: string; sha256: string }> }
export function checkVersion(version: string): string;
export function newestVersion(index: { version: string; files?: string[] }[]): string;
export function pinFromShasums(text: string, version: string): { version: string; targets: NodePin["targets"] };
export function gpgvSigned(ascFile: string, keyringFile: string, dir: string): { text: string; key: string };
export function bumpNodePin(options: {
  pinFile: string;
  version?: string;
  keyring?: string;
  fetch?: (url: string) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;
  verify?: (ascFile: string, keyringFile: string, dir: string) => { text: string; key: string };
}): Promise<NodePin>;
