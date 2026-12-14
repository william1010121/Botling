import { DISPATCH_RESOURCES } from "../dispatch-resources";

export function dispatchPreload(main: boolean, shell: boolean, href: string, invoke: (channel: string) => Promise<unknown>) {
  if (!main || !shell || href !== "app://botling/index.html") return {};
  return {
    dispatchResources: (...args: unknown[]) => args.length ? Promise.resolve(null) : invoke(DISPATCH_RESOURCES),
  };
}
