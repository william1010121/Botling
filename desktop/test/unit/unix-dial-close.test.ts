import { EventEmitter } from "node:events";
import { createConnection, type Socket } from "node:net";
import { expect, it, vi } from "vitest";
import { unixDial } from "../../src/main-v3/unix-dial";

vi.mock("node:net", () => ({ createConnection: vi.fn() }));

it("U2/U5 ignores the queued dial error after destroy and keeps the error listener until native close", () => {
  const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  vi.mocked(createConnection).mockReturnValueOnce(socket as unknown as Socket);
  const onError = vi.fn();
  const closed = vi.fn();
  const connection = unixDial({ path: "/botlingd.sock", onError })({ open: () => {}, frame: () => {}, close: closed });
  connection.close();
  expect(socket.destroy).toHaveBeenCalledOnce();
  const lateError = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  expect(() => socket.emit("error", lateError)).not.toThrow();
  expect(onError).not.toHaveBeenCalled();
  expect(closed).toHaveBeenCalledOnce();
  socket.emit("close");
  expect(socket.listenerCount("error")).toBe(0);
});
