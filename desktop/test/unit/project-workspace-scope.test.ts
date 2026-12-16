import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectWorkspaceScope } from "../../src/core/project-workspace-scope";
import { tempDir } from "../helpers";

describe("projectWorkspaceScope", () => {
  it("rejects either nesting direction after resolving symlinks", () => {
    const root = tempDir("workspace-scope");
    const data = join(root, "data");
    const child = join(data, "project");
    const alias = join(root, "alias");
    mkdirSync(child, { recursive: true });
    symlinkSync(child, alias, "dir");
    expect(() => projectWorkspaceScope(root, data)).toThrow(/separate from Botling app data/);
    expect(() => projectWorkspaceScope(alias, data)).toThrow(/separate from Botling app data/);
    expect(projectWorkspaceScope(tempDir("independent"), data).identity).toMatch(/^\d+:\d+$/);
  });

  it("refuses a file workspace", () => {
    const root = tempDir("workspace-scope");
    const data = tempDir("independent-data");
    const file = join(root, "file");
    writeFileSync(file, "");
    expect(() => projectWorkspaceScope(file, data)).toThrow(/separate from Botling app data/);
  });

  it.skipIf(process.platform === "darwin")("refuses a workspace path longer than the shared limit", () => {
    const root = tempDir("workspace-scope");
    const data = tempDir("independent-data");
    const path = join(root, ...Array(12).fill("a".repeat(180)));
    mkdirSync(path, { recursive: true });
    expect(() => projectWorkspaceScope(path, data)).toThrow();
  });
});
