import type { Migration } from "../schema";

/**
 * `cards.decisionRev`: the seq of the entry that last changed what the user decides on (read-model.ts), which the §11.5 basis
 * check compares. NULL (every row written before this column) reads as `rev`, the stricter of the two.
 */
export const cardDecisionRevMigration: Migration = {
  version: 23,
  description: "cards.decisionRev: a card's revision that display-only updates do not move",
  up(db) {
    db.exec("ALTER TABLE cards ADD COLUMN decisionRev INTEGER");
  },
};
