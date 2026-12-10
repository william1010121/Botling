// What every area file of the plugin host API's method table shares (see ../plugin-api-table.ts): the shape of a row and the helper that declares one.
/** Access to owned data is checked after the permission gate. */
export type ApiAccess =
  | { readonly permission?: never; readonly owns?: never; readonly what?: never }
  | { readonly permission: string; readonly owns?: "note"; readonly what: string }
  | { readonly permission?: never; readonly owns: "note"; readonly what: string };

/** Schema-free descriptors indexed by `<area>.<member>`. */
export type ApiArea = Readonly<Record<string, ApiAccess>>;

export const EMPTY_API = {} satisfies ApiArea;
