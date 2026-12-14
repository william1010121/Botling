// Satellite side of design P (docs/remote-server-ssh.md): satellite mode, `peer.token`, the peer hello and the peer
// request dispatcher.
export { contentReadHandler, type ContentReadOptions } from "./content";
export {
  folderRoot, FolderRoot, PEER_TOKEN_FILE, peerTokenPath, readPeerToken, readSatelliteConfig, SATELLITE_CONFIG_FILE, SatelliteConfig,
  SatelliteConfigError, satelliteConfigPath, SatelliteFolder, setUpSatellite,
} from "./config";
export { PEER_HANDLERS, PeerDispatcher, type PeerAnswer, type PeerContext, type PeerGrant, type PeerHandler, type PeerHandlerTable, type PeerHost } from "./dispatch";
export { admitHello, Satellite, satelliteCoreOptions, type HelloAdmission, type SatelliteGate } from "./satellite";
export { checkFolder, PEER_WORKER_HANDLERS, recheckFolder, SATELLITE_WORKER_TOOLS, SatelliteWorkers, type SatelliteWorkersHost } from "./workers";
export { claudeSatelliteCores } from "./satellite-claude";
export { PeerStream, PeerStreamReader, PEER_ACKED_KEEP_MS, PEER_STREAM_CAP_BYTES } from "./stream";
