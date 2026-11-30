// The Unix-socket dial moved to the server (server/unix-dial.ts: the admin client dials with it too); the shell keeps this path.
export { unixDial, type UnixDialOptions } from "../server/unix-dial";
