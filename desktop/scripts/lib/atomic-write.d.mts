import type { WriteFileOptions } from "node:fs";
export function writeFileAtomic(file: string, contents: string | NodeJS.ArrayBufferView, options?: WriteFileOptions): void;
