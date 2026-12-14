export const SATELLITE_PARTS: readonly string[];
export function skipped(path: string): boolean;
export function satelliteEntries(outDir: string): { path: string; mode: number }[];
export function satelliteTar(outDir: string): Buffer;
export function gzipFixed(data: Buffer): Buffer;
export function packSatellite(options: { outDir: string; dest: string; packageVersion: string }): { file: string; sha256: string; version: string; bytes: number };
