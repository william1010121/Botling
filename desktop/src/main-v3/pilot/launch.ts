export function usePilot(argv: readonly string[], env: NodeJS.ProcessEnv, packagedDefault: unknown = undefined) {
  if (argv.includes("--core-v3") || env.BOTLING_CORE_V5 === "0") return false;
  return argv.includes("--core-v5") || env.BOTLING_CORE_V5 === "1" || packagedDefault === true;
}
