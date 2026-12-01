import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import packageJson from "../../package.json";
import { MemoryFeStorage, type Dial } from "../../src/fe-link";
import { ServerClient } from "../../src/main-v3/server-client";
import { encodeFrame, PROTOCOL_VERSION } from "../../src/protocol";
import { MIN_FE_VERSION } from "../../src/server/botlingd-start";
import { botlingdCommand, botlingdEnv, testRoot } from "../botlingd-harness";
import { desktop } from "../helpers";

it("reports the package version in both botlingd bundles", () => {
  const dataDir = testRoot("version");
  try {
    const standalone = botlingdCommand(dataDir, ["status", "--json"]);
    expect(standalone.code, standalone.stderr).toBe(0);
    expect(JSON.parse(standalone.stdout)).toMatchObject({ version: packageJson.version });

    const app = execFileSync(process.execPath, ["--no-warnings", join(desktop, "out/main-v3/main.cjs"), "--botlingd", "status", "--json"], {
      env: botlingdEnv(dataDir), encoding: "utf8", timeout: 10_000,
    });
    expect(JSON.parse(app)).toMatchObject({ version: packageJson.version });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it.each([undefined, "2.9.9"])("negotiates the compatibility floor with a desktop version override of %s", async (feVersion) => {
  const send = vi.fn<(frame: string) => void>();
  const dial = vi.fn<Dial>(() => ({ send, close: () => {} }));
  const desktopClient = new ServerClient(
    { script: "unused", env: {}, onEvent: () => {}, audit: () => {} },
    { dial, storage: () => new MemoryFeStorage(), readToken: () => "t".repeat(32), feVersion },
  );
  try {
    desktopClient.start();
    await desktopClient.ready();
    const [[handlers]] = dial.mock.calls;
    handlers.open();
    expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({ t: "hello", feVersion: feVersion ?? packageJson.version });

    expect(MIN_FE_VERSION).toBe("3.0.0-m1");
    const welcome = encodeFrame({
      t: "welcome", serverId: "srv1", protocol: { min: PROTOCOL_VERSION, max: PROTOCOL_VERSION },
      minFeVersion: MIN_FE_VERSION, rosterDigest: null, servers: [], next: {}, views: {},
    }, "server", { local: true });
    if (!welcome.ok) throw new Error(welcome.detail);
    handlers.frame(welcome.text);

    expect(desktopClient.attachedServerId()).toBe(feVersion === undefined ? "srv1" : null);
    if (feVersion !== undefined) expect(JSON.parse(send.mock.calls[1][0])).toMatchObject({ t: "bye", reason: "version" });
  } finally {
    await desktopClient.stop();
  }
});
