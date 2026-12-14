// Botling 3 wire protocol: the peer link's stream (design P, docs/remote-server-ssh.md "The `peer:` stream").
// The primary `botlingd` dials a satellite with `hello { as: "peer" }` and reads only `peer:<its deviceId>`, the
// satellite's worker events for that primary. The role rules are in roles.ts; the `peer` commands in contract/peer.ts.

/** The prefix of a peer stream: `peer:<primary serverId>`. */
export const PEER_STREAM_PREFIX = "peer:";

/** The one stream a peer session of primary `primary` may read. */
export function peerStreamId(primary: string): string {
  return `${PEER_STREAM_PREFIX}${primary}`;
}

/** Whether a stream id is a peer stream (only a peer session may name one). */
export function isPeerStream(stream: string): boolean {
  return stream.startsWith(PEER_STREAM_PREFIX);
}
