/** Where a bot's session starts (absolute cwd), its additional directories and its wake note. */
export interface SessionFolder {
  cwd: string;
  addDirs?: string[];
  note?: string;
}
