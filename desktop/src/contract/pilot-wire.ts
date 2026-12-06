export const PILOT_POST = "botling:pilot:post";
export const PILOT_CONNECT = "botling:pilot:connect";
export const PILOT_SHELL_MOUNTED = "botling:pilot:shell-mounted";
export const PILOT_MACHINES = "botling:pilot:machines";
export const PILOT_RELOAD_UI = "botling:pilot:reload-ui";
export const PILOT_RESTART_CORE = "botling:pilot:restart-core";
export const PILOT_RESTART_APP = "botling:pilot:restart-app";
export const PILOT_EVENT = "botling:pilot:event";
export const pilotOrigin = "botling-pilot://desktop";
export const pilotPage = pilotOrigin + "/index.html";
export const pilotFrameScheme = "botling-pilot-frame";
export const pilotFrameOrigin = pilotFrameScheme + "://assets";

export const pilotHtmlScheme = "botling-pilot-html";
export const pilotHtmlOrigin = pilotHtmlScheme + "://visuals";

export function isPilotPage(url: string | undefined) {
  return url === pilotPage || url?.startsWith(pilotPage + "#") === true;
}
