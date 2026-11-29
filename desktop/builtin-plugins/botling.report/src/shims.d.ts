// The plugin build bundles KaTeX fonts with esbuild base64 loader (src/lib/katex-fonts.ts); the app-wide typecheck sees it here.
declare module "*.woff2" {
  const base64: string;
  export default base64;
}
