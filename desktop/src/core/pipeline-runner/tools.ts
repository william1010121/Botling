export const PIPELINE_TOOLS = [
  "app_pipeline_preflight", "app_pipeline_run", "app_pipeline_status", "app_pipeline_cancel",
] as const;
export type PipelineTool = typeof PIPELINE_TOOLS[number];
export const isPipelineTool = (name: string): name is PipelineTool => (PIPELINE_TOOLS as readonly string[]).includes(name);
