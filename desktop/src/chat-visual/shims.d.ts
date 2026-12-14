// The chat diagram worker bundles KaTeX fonts with esbuild's base64 loader (lib/katex-fonts.ts); the app-wide typecheck sees it here.
declare module "*.woff2" {
  const base64: string;
  export default base64;
}
