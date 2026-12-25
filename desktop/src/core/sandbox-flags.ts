/**
 * The sandbox switch this process was started with, for every second copy of the app it starts or writes a command for.
 * A Linux AppImage's AppRun adds `--no-sandbox` where user namespaces are restricted (Ubuntu 24.04), and a copy started
 * without it aborts.
 */
export const sandboxFlags = (argv: readonly string[] = process.argv): string[] => (argv.includes("--no-sandbox") ? ["--no-sandbox"] : []);
