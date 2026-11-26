// The front end's side of Botling 3 (protocol v1 §13): socket client, durable outbox with origin epoch and counters,
// stream cursors, live buffer and connection states. Pure TypeScript with a storage interface; the desktop's
// `node:sqlite` storage is in ./sqlite-storage (imported directly).
export * from "./storage";
export * from "./connection-state";
export * from "./cursors";
export * from "./outbox";
export * from "./link";
export * from "./sha256";
export * from "./server-switch";
