// A bad network between the page and the relay, for measure.mjs: a TCP proxy that adds delay (with jitter, order kept),
// caps bandwidth, stalls, silently swallows (a dead connection) and drops everything for a while. A WebSocket runs over
// TCP, which hides lost packets as delay, so stalls and cuts are what is simulated.
import { connect, createServer } from "node:net";

export async function startProxy(targetPort) {
  const net = { delayMs: 0, jitterMs: 0, bytesPerSec: 0, stallUntil: 0, downUntil: 0, bytesDown: 0, bytesUp: 0 };
  const pairs = new Set();
  // One queue a direction, drained by one timer, so the order is kept and a close comes after the bytes before it.
  const lane = (to, down) => {
    let free = 0;
    let last = 0;
    const queue = [];
    let timer = null;
    const drain = (pair) => {
      timer = null;
      while (queue.length && queue[0].at <= Date.now()) {
        const { piece } = queue.shift();
        if (pair.dead || pair.hole || to.destroyed) continue;
        if (piece) to.write(piece); else to.end();
      }
      if (queue.length) timer = setTimeout(() => drain(pair), queue[0].at - Date.now());
    };
    return (chunk, pair) => {
      if (chunk) { if (down) net.bytesDown += chunk.length; else net.bytesUp += chunk.length; }
      // In pieces, so a large frame takes its transfer time and others wait behind it.
      for (let at = 0; at === 0 || (chunk && at < chunk.length); at += 1460) {
        const piece = chunk ? chunk.subarray(at, at + 1460) : null;
        const now = Date.now();
        free = Math.max(free, now) + (net.bytesPerSec && piece ? (piece.length / net.bytesPerSec) * 1000 : 0);
        last = Math.max(last, free + net.delayMs + (Math.random() * 2 - 1) * net.jitterMs, net.stallUntil);
        queue.push({ piece, at: last });
      }
      if (!timer) drain(pair);
    };
  };
  const server = createServer((client) => {
    if (Date.now() < net.downUntil) { client.destroy(); return; }
    const upstream = connect(targetPort, "127.0.0.1");
    const pair = { client, upstream, dead: false, hole: false };
    pairs.add(pair);
    const up = lane(upstream, false);
    const down = lane(client, true);
    client.on("data", (chunk) => up(chunk, pair));
    upstream.on("data", (chunk) => down(chunk, pair));
    const close = () => { pairs.delete(pair); pair.dead = true; client.destroy(); upstream.destroy(); };
    for (const socket of [client, upstream]) socket.on("error", close);
    client.on("end", () => up(null, pair));
    upstream.on("end", () => down(null, pair));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const cut = () => { for (const pair of [...pairs]) { pair.dead = true; pair.client.destroy(); pair.upstream.destroy(); } pairs.clear(); };
  return {
    port: server.address().port,
    net,
    set(profile) { Object.assign(net, profile); },
    cut,
    /** No network for this long: every connection is cut and new ones are refused. */
    down(ms) { net.downUntil = Date.now() + ms; cut(); },
    up() { net.downUntil = 0; },
    /** Nothing moves for this long; the connections stay. */
    stall(ms) { net.stallUntil = Date.now() + ms; },
    /** The connections open now go silent for good without closing (a phone that changed networks). */
    blackhole() { for (const pair of pairs) pair.hole = true; },
    close() { cut(); server.close(); },
  };
}
