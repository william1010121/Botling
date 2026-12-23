import { it } from "vitest";
import { bench } from "../../../bench/prune/bench";
import { desktop } from "../helpers";

it("prune bench", () => bench("1468d0f39", desktop), 600_000);
