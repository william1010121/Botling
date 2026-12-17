// M7-O04: the pin of the built-in orchestration plugin. This is the sha256 of builtin-plugins/botling.orchestration/rules.json as it
// ships. Core uses that file's rules only when the bytes it read hash to this; any other file (a bot's edit, a changed install) is
// refused and core uses its own rules (plugin-rules.ts). Changing rules.json on purpose means changing this line in the same commit:
// test/unit/orchestration-plugin.test.ts fails until it matches.
export const BUILTIN_RULES_SHA256 = "48516296136b4920e3a0bd5d278e62f3ced715330d19e5cd6b090c819e897e5a";
