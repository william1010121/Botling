import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, runRules } from "./check.mjs";
import rule from "./rules/swallowed-catch.mjs";

test("comment-only and empty catch blocks grow the count; handling is exempt", () => {
  const path = "desktop/src/core/store.ts";
  const text = 'const example = "catch {}";\ntry { read(); } catch (err) { ignore(err, "optional state"); }';
  const baseline = { rules: { [rule.id]: {} } };
  const regressions = (input) => compare([rule], runRules([rule], [{ path, text: input }]), baseline).regressions;
  assert.deepEqual(regressions(text), []);
  const [finding] = regressions(text + "\ntry { read(); } catch (err) { /* best effort */ }\ntry { read(); } catch { // ignored\n ; }");
  assert.equal(finding.now, 2);
  assert.deepEqual(finding.findings.map(({ line }) => line), [3, 4]);
});
