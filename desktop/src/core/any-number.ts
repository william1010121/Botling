import { z } from "zod";

/** Every number, NaN and the infinities included (`z.number()` alone takes finite ones only). */
export const anyNumber = z.union([z.number(), z.nan(), z.literal([Infinity, -Infinity])]);
