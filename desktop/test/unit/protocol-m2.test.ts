import { describe, expect, it } from "vitest";
import { Command as ContractCommand, type CommandType } from "../../src/contract";
import { COMMAND_SCOPES } from "../../src/protocol";
import { COMMAND_ROUTES } from "../../src/server/intents";

const commandTypes = ContractCommand.options.map((option) => option.shape.type.value as CommandType).sort();

describe("protocol M2: scopes", () => {
  it("gives every contract command a scope", () => {
    expect(Object.keys(COMMAND_SCOPES).sort()).toEqual(commandTypes);
    expect(Object.keys(COMMAND_ROUTES).sort()).toEqual(commandTypes);
  });

  it("agrees with the server's routes: app commands are machine, reads never mutate, the core set is not read", () => {
    for (const type of commandTypes) {
      const route = COMMAND_ROUTES[type].kind;
      const scope = COMMAND_SCOPES[type];
      if (route === "app") expect(scope, type).toBe("machine");
      if (route === "read") expect(["read", "admin", "machine"], type).toContain(scope);
      if (route === "intent") expect(["reply", "approve", "manage", "server"], type).toContain(scope);
      // Peer commands (design P): only a peer link asks them, as a req, never through a slot.
      expect(route === "peer", type).toBe(scope === "peer");
    }
  });

});

it("classifies chat opening and metadata as read operations", () => {
  expect(COMMAND_SCOPES["chat.open"]).toBe("read");
  expect(COMMAND_SCOPES["chat.meta"]).toBe("read");
});
