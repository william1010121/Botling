/** Reconcile settings on attachment while letting a later attachment or push supersede the read. */
export function createShellSettingsSync<Settings>(
  get: () => Promise<Settings>,
  apply: (settings: Settings) => void,
) {
  let revision = 0;
  return {
    async refresh() {
      const requestedAt = ++revision;
      const settings = await get();
      if (requestedAt === revision) apply(settings);
    },
    updated(settings: Settings) {
      revision += 1;
      apply(settings);
    },
  };
}
