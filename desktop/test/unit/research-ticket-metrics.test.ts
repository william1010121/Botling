// The live chart's reader (botling.tickets metrics.ts): the numbers a worker's log repeats, with their x, as written;
// dates and times never become points; the points are kept across sends of the log's newest lines.
import { expect, it } from "vitest";
import { MAX_CHARTS, MAX_POINTS, MIN_POINTS, chartable, feed, readLine, type History } from "../../builtin-plugins/botling.tickets/src/metrics";

it("reads named values and their x from the formats a log writes, keeping each value's text", () => {
  expect(readLine("[page 14/20] QP0  0.11331 bpp  CER 11.2%")).toEqual({
    axis: "page", x: 14, xText: "page 14/20", xMax: 20,
    values: [{ name: "bpp", y: 0.11331, yText: "0.11331" }, { name: "CER", y: 11.2, yText: "11.2%" }],
  });
  expect(readLine("step 6420/10000 loss=0.0213 lr=3.0e-4 acc: 91.2%")).toEqual({
    axis: "step", x: 6420, xText: "step 6420/10000", xMax: 10000,
    values: [{ name: "loss", y: 0.0213, yText: "0.0213" }, { name: "lr", y: 0.0003, yText: "3.0e-4" }, { name: "acc", y: 91.2, yText: "91.2%" }],
  });
  expect(readLine("Epoch 3 - train_loss 0.41 - val_loss: 0.52")).toMatchObject({
    axis: "epoch", x: 3, xText: "Epoch 3", xMax: null, values: [{ name: "train_loss", yText: "0.41" }, { name: "val_loss", yText: "0.52" }],
  });
  expect(readLine("loss 0.5")).toEqual({ axis: null, x: null, xText: null, xMax: null, values: [{ name: "loss", y: 0.5, yText: "0.5" }] });
  expect(readLine("[arm 2/24] BA 76.3 · reward -1,250")).toMatchObject({ axis: "arm", x: 2, values: [{ name: "BA", yText: "76.3" }, { name: "reward", y: -1250, yText: "-1,250" }] });
});

it("never makes a point of a date, a time, an id, a count or a setting", () => {
  expect(readLine("2026-12-15 17:04:12 | step 500/10000 | loss=0.4123")).toMatchObject({ axis: "step", x: 500, values: [{ name: "loss", yText: "0.4123" }] });
  expect(readLine("2026-12-15T09:08:37Z loss 0.3")?.values).toEqual([{ name: "loss", y: 0.3, yText: "0.3" }]);
  for (const line of ["[17:04:12] eval done", "ETA 00:05:12", "2026/12/15 09:00", "job 3538 完成 10,000 步", "seed 3 gpu 0 rank 1",
    "Starting eval with 20 pages", "python eval_cer.py --pages 20", "", "沒有數字的一行",
    // Review 04abd47f: month-name and M/D/YYYY dates, ids by any name, words after a number that are not its unit,
    // counts (x of y) and durations.
    "Dec 15 17:04:12 host train: started", "job 48213 started on gpu 1", "Slurm job_id=4821 array 3", "task_id 7 run_id=12",
    "processing file 3 of 10", "took 12.3s", "eval took 5 min", "12/15/2026 17:04 INFO started", "15 Dec 2026 ready",
    "WARNING 3", "INFO 12"]) expect(readLine(line)).toBeNull();
  expect(readLine("Dec 15 17:04:12 host train: loss=0.31")?.values).toEqual([{ name: "loss", y: 0.31, yText: "0.31" }]);
  expect(readLine("15 Dec 2026 loss 0.3")?.values).toEqual([{ name: "loss", y: 0.3, yText: "0.3" }]);
  expect(readLine("12/15/2026 17:04 INFO loss=0.3")?.values).toEqual([{ name: "loss", y: 0.3, yText: "0.3" }]);
  expect(readLine("Run 2 of 5: bpp 0.11331")?.values).toEqual([{ name: "bpp", y: 0.11331, yText: "0.11331" }]);
  expect(readLine("loss 0.3 after warmup")?.values).toEqual([{ name: "loss", y: 0.3, yText: "0.3" }]);
  expect(readLine("top1 76.3 top5 93.1 f1 0.82")?.values.map(value => value.name)).toEqual(["top1", "top5", "f1"]);
  // 「page 3 of 20」 is an x with its end.
  expect(readLine("page 3 of 20: CER 10.6%")).toMatchObject({ axis: "page", x: 3, xMax: 20, xText: "page 3 of 20", values: [{ name: "CER" }] });
});

it("keeps the points across sends of the log's newest lines, skipping lines already read and replacing a point at a seen x", () => {
  const lines = Array.from({ length: 6 }, (_, i) => `[page ${i + 1}/20] CER 1${i}.5%`);
  let history: History | null = null;
  // As the app reads a log: its last two lines each time, one new line a time.
  for (let i = 1; i <= lines.length; i++) history = feed(history, lines.slice(Math.max(0, i - 2), i));
  const cer = () => history!.series.find(series => series.name === "CER")!;
  expect(cer().points.map(point => point.yText)).toEqual(["10.5%", "11.5%", "12.5%", "13.5%", "14.5%", "15.5%"]);
  expect(cer()).toMatchObject({ axis: "page", xMax: 20 });
  expect(cer().points[2]).toEqual({ x: 3, xText: "page 3/20", y: 12.5, yText: "12.5%" });
  // The same send again adds nothing; a reading at a seen x replaces it; a line by order is not put on a page series.
  history = feed(history, lines.slice(-2));
  expect(cer().points).toHaveLength(6);
  history = feed(history, ["[page 3/20] CER 9.9%", "CER 1.0%"]);
  expect(cer().points.map(point => point.yText)).toEqual(["10.5%", "11.5%", "9.9%", "13.5%", "14.5%", "15.5%"]);

  // Mixed lines: prose and warnings between the readings are skipped; lines with no x go by their order.
  let order: History | null = null;
  for (const send of [["starting run", "loss 0.9"], ["loss 0.9", "warning: slow disk"], ["loss 0.7", "loss 0.6"]]) order = feed(order, send);
  expect(order!.series).toEqual([{ name: "loss", axis: null, xMax: null, points: [
    { x: 1, xText: null, y: 0.9, yText: "0.9" }, { x: 2, xText: null, y: 0.7, yText: "0.7" }, { x: 3, xText: null, y: 0.6, yText: "0.6" }] }]);
});

it("charts only the series with enough points, at most MAX_CHARTS, and keeps MAX_POINTS of each", () => {
  const short = feed(null, Array.from({ length: MIN_POINTS - 1 }, (_, i) => `step ${i + 1} loss ${i}`));
  expect(chartable(short)).toEqual([]);
  const names = ["alpha", "beta", "gamma", "delta", "eps"];
  const wide = feed(null, Array.from({ length: MIN_POINTS }, (_, i) => `step ${i + 1} ` + names.map(name => name + " " + i).join(" ")));
  expect(chartable(wide).map(series => series.name)).toEqual(names.slice(0, MAX_CHARTS));
  const long = feed(null, Array.from({ length: MAX_POINTS + 5 }, (_, i) => `step ${i + 1} loss ${i}`));
  const points = long.series[0]!.points;
  expect(points).toHaveLength(MAX_POINTS);
  expect(points[0]!.x).toBe(6);
  expect(chartable(null)).toEqual([]);
});

it("keeps a time its key measures with its unit, and never charts a month in any case, an address, a version or a sample", () => {
  expect(readLine("latency 20ms")?.values).toEqual([{ name: "latency", y: 20, yText: "20ms" }]);
  expect(readLine("step 40 step_time 0.41 s p99: 31 ms loss 0.2")?.values).toEqual([
    { name: "step_time", y: 0.41, yText: "0.41 s" }, { name: "p99", y: 31, yText: "31 ms" }, { name: "loss", y: 0.2, yText: "0.2" }]);
  // A duration stays one: its key does not measure a time.
  for (const line of ["took 12.3s", "elapsed 5 min", "ETA 3 h", "eval took 20ms"]) expect(readLine(line)).toBeNull();
  for (const line of ["march 2026", "Report for MARCH 2026", "march 15 done", "dec 15 17:04:12 host started", "Mar, 2026",
    "connected to 10.0.0.12", "listening on 192.168.1.5:8080", "torch 2.5.1 cuda 12.4", "sample 3", "samples 1000", "idx 41"]) {
    expect(readLine(line)).toBeNull();
  }
  expect(readLine("sample 3 loss 0.25 from 10.0.0.12:22")?.values).toEqual([{ name: "loss", y: 0.25, yText: "0.25" }]);
  expect(readLine("march 2026 run: bpp 0.113")?.values).toEqual([{ name: "bpp", y: 0.113, yText: "0.113" }]);
  // A throughput is not a sample number.
  expect(readLine("throughput 812.5 samples/s")?.values).toEqual([{ name: "throughput", y: 812.5, yText: "812.5" }]);
});
