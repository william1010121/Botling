// Who a request is made on behalf of (a plugin frame's request carries `{ plugin }`). The renderer's client posts it over the preload
// bridge and the main process's adapter validates it, so main never imports renderer code.
export interface RequestVia {
  plugin: string;
}
