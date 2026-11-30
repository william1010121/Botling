// The file-serving code moved to the server (server/content/serve-file.ts): the daemon serves plugin reads with it
// and must not import the shell. This path keeps the names the Electron main and the tests import.
export { fileHeaders, previewResponse, rangedResponse, type ServeOptions } from "../server/content/serve-file";
