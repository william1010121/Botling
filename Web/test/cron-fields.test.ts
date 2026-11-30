import { describe, expect, it } from "vitest";
import { cronFieldValues, parseCronFields } from "../src/cron-fields";

describe("cronFieldValues", () => {
  it("reads a star, a number, a range, a list and steps", () => {
    expect(cronFieldValues("*", 1, 3)).toEqual([1, 2, 3]);
    expect(cronFieldValues("5", 0, 59)).toEqual([5]);
    expect(cronFieldValues("1-5", 0, 7)).toEqual([1, 2, 3, 4, 5]);
    expect(cronFieldValues("3,1", 0, 7)).toEqual([1, 3]);
    expect(cronFieldValues("*/15", 0, 59)).toEqual([0, 15, 30, 45]);
    expect(cronFieldValues("0-30/10", 0, 59)).toEqual([0, 10, 20, 30]);
    expect(cronFieldValues("50/5", 0, 59)).toEqual([50, 55]);
    expect(cronFieldValues("1,1-2", 0, 59)).toEqual([1, 2]);
  });
  it("refuses what is not a field or leaves its range (fail closed)", () => {
    for (const bad of ["", ",", "a", "5-", "-5", "1-2-3", "*/0", "*/x", "5/0", "60", "5-2", "0x5", "1e1", "5.0", "*-5", "1,,2", " 5", "*/2/3"]) expect(cronFieldValues(bad, 0, 59), bad).toBeNull();
    expect(cronFieldValues("0", 1, 31)).toBeNull();
    expect(cronFieldValues("8", 0, 7)).toBeNull();
  });
});

describe("parseCronFields", () => {
  it("returns the fields as written and as sets", () => {
    const cron = parseCronFields("  30 18 * * 1,4 ")!;
    expect([cron.minute, cron.hour, cron.dom, cron.month, cron.dow]).toEqual(["30", "18", "*", "*", "1,4"]);
    expect([...cron.minutes]).toEqual([30]);
    expect([...cron.hours]).toEqual([18]);
    expect(cron.days.size).toBe(31);
    expect(cron.months.size).toBe(12);
    expect([...cron.weekdays]).toEqual([1, 4]);
    expect([cron.daysRestricted, cron.weekdaysRestricted]).toEqual([false, true]);
  });
  it("folds a written 7 into Sunday", () => {
    expect([...parseCronFields("0 9 * * 7")!.weekdays]).toEqual([0]);
    expect([...parseCronFields("0 9 * * 0,7")!.weekdays]).toEqual([0]);
    expect([...parseCronFields("0 9 * * 5-7")!.weekdays]).toEqual([5, 6, 0]);
  });
  it("marks a restricted day-of-month", () => {
    const cron = parseCronFields("0 9 22 10 *")!;
    expect([cron.daysRestricted, cron.weekdaysRestricted]).toEqual([true, false]);
  });
  it("is null for anything but five valid fields", () => {
    for (const bad of ["", "not cron", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8", "*/0 * * * *", "@daily", "0 9 * * mon"]) expect(parseCronFields(bad), bad).toBeNull();
  });
});
