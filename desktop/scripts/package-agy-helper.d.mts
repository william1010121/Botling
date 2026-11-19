export interface PackageAgyHelperOptions {
  platform?: string; arch?: string;
  compile?: (root: string, file: string) => unknown;
  verify?: (file: string) => unknown;
}
export function packageAgyHelper(root: string, options?: PackageAgyHelperOptions): void;
/** The folders under out/ whose bundle reads agy-file-helper.base64 from its own folder. */
export const AGY_HELPER_BUNDLE_DIRS: string[];
/** Copies out/core/agy-file-helper.base64 beside every other bundle that reads it; does nothing when the build made none. */
export function placeAgyHelper(out: string): void;
