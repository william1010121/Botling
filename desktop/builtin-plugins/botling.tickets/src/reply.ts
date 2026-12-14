// 「你的回覆」: a reply the user wrote on a ticket, answered in place. Its strip walks the stages above the report, then
// shows the answer with chips naming the report sections it added or changed (marked in the report frame by CSS).
import type { Review, Ticket } from "./store";
import type { menus } from "./menu";
import { REVIEW_STAGES } from "./model";
import { type ReportMarks, sectionHeading } from "./report-frame";
import { type IconName, button, el, heading, icon, stamp, stateLabel, svgIcon } from "./dom";

export const STAGE_NAMES = ["已送出", "主 bot 收到", "回答／套用中", "完成"] as const;

/** The user's latest reply while the coordinator has not started on it (no progress step written after it). */
export function waitingReply(ticket: Ticket) {
  const review = ticket.reviews?.at(-1), last = ticket.steps.at(-1);
  return review && (review.stage === "sent" || review.stage === "received") && !(last && last.at > review.at) ? review : undefined;
}

export function replyDelivery(review: Review) {
  if (review.stage !== "sent") return "";
  switch (review.delivery) {
    case "sending": return "等待主 bot 接收";
    case "uncertain": return "傳送結果未確認，請查閱主 bot 的會話";
    case "pending":
    case "failed": return "主 bot 尚未收到回覆";
    case "sent": return "";
  }
}

/** The report sections the latest answered reply added or changed; earlier answers keep theirs in 審視紀錄. */
export function reportMarks(ticket: Ticket): ReportMarks | undefined {
  const review = ticket.reviews?.at(-1);
  return review?.stage === "done" && (review.added.length || review.changed.length)
    ? { added: review.added, changed: review.changed } : undefined;
}

/** Each section id's title: the same first direct-child heading the frame's marks tag (report-frame.ts). */
export function sectionTitles(html: string | null | undefined) {
  const titles = new Map<string, string>();
  if (!html) return titles;
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const section of doc.querySelectorAll("[id]")) {
    const title = sectionHeading(section)?.textContent?.replace(/\s+/g, " ").trim();
    if (title && !titles.has(section.id)) titles.set(section.id, title);
  }
  return titles;
}

// One parse per report text; the key is the text itself, so a report of another ticket never lends its titles.
let titled: { source: string | null | undefined; map: Map<string, string> } = { source: null, map: new Map() };
function titlesOf(source: string | null | undefined) {
  if (titled.source !== source) titled = { source, map: sectionTitles(source) };
  return titled.map;
}

export function reviewItems(ticket: Ticket) {
  const reviews = ticket.reviews ?? [];
  return [heading("審視紀錄 · " + ticket.id), ...reviews.map((review, index) => {
    const item = el("div", "review-entry");
    const line = el("span", "line");
    line.append(el("span", "id", "#" + (index + 1)), el("span", "", STAGE_NAMES[REVIEW_STAGES.indexOf(review.stage)]), stamp(review.at));
    item.append(line, el("span", "words", review.text));
    if (review.answer) {
      const answer = el("span", "words answer");
      const label = el("b", "", "答 ");
      answer.append(label, review.answer);
      item.append(answer);
    }
    return item;
  }).reverse()];
}

type Menu = ReturnType<typeof menus>;

/** What the strip needs from the panel, read at draw time. */
export type ReplyHost = Readonly<{
  reply: HTMLElement;
  reading: boolean;
  /** This ticket's loaded report text, or null / undefined when none is loaded for it: chip titles come only from it. */
  report: string | null | undefined;
  /** Answered replies the user folded to their first line, by request id (this mount only). */
  folded: Set<string>;
  menu: Readonly<Pick<Menu, "attach">>;
  redraw(): void;
  retry(id: string, requestId: string): void;
}>;

/**
 * Draws the latest reply on this ticket. The report is never dimmed: a coordinator turn that fails leaves the reply at
 * 回答／套用中 with the report as it was. 「報告更新中」 shows only while the reply is being worked on and the ticket is
 * 執行中 (the coordinator sets 執行中 when it sends the work out); it ends when the reply is done or the ticket leaves 執行中.
 */
export function drawReply(host: ReplyHost, ticket: Ticket) {
  const { reply, reading, folded: foldedReplies, menu } = host;
  const reviews = ticket.reviews ?? [], review = reviews.at(-1);
  reply.hidden = reading || !review;
  reply.replaceChildren();
  if (!review || reading) return;
  const done = review.stage === "done", folded = done && foldedReplies.has(review.requestId);
  const strip = el("div", done ? "strip done" : "strip live"), top = el("div", "top"), you = el("span", "you"), who = el("b");
  who.append(svgIcon("bubble", 13), "你");
  const words = el("span", "clip", review.text);
  words.title = review.text;
  you.append(who, words);
  top.append(you);
  if (!done) top.append(stamp(review.at));
  const count = button("", null, "hist");
  count.append(svgIcon("history", 14), String(reviews.length), svgIcon("chevronDown", 11));
  top.append(menu.attach(count, "reviews", "審視紀錄 · " + reviews.length + " 則回覆", () => reviewItems(ticket)));
  if (done) {
    top.append(icon(folded ? "chevronRight" : "chevronDown", folded ? "展開回答" : "收合回答", () => {
      if (!foldedReplies.delete(review.requestId)) foldedReplies.add(review.requestId);
      host.redraw();
    }));
  }
  strip.append(top);
  if (!done) {
    const at = REVIEW_STAGES.indexOf(review.stage), line = el("div", "flowline");
    line.setAttribute("aria-label", "回覆進度：" + STAGE_NAMES[at]);
    STAGE_NAMES.forEach((name, index) => {
      if (index) line.append(el("i", "ln"));
      line.append(el("span", index < at ? "dot done" : index === at ? "dot now" : "dot"), el("span", index === at ? "on" : "", name));
    });
    const problem = replyDelivery(review);
    if (problem) {
      line.append(el("span", "reply-note", " · " + problem));
      if (review.delivery === "failed" || review.delivery === "pending") {
        line.append(icon("refresh", "重新傳送回覆", () => host.retry(ticket.id, review.requestId)));
      }
    }
    strip.append(line);
  } else if (!folded) {
    const answer = el("div", "ans"), label = el("span", "lbl"), links = el("div", "links");
    label.append(svgIcon("check", 12), "答");
    answer.append(label, review.answer ?? "");
    const titles = titlesOf(host.report);
    // Plain labels, not links: the sections are marked in the report below.
    const chip = (iconName: IconName, text: string, title: string, id: string) => {
      const node = el("span", "chip", text);
      node.prepend(svgIcon(iconName, 11));
      node.title = title;
      node.dataset.section = id;
      return node;
    };
    for (const id of review.added) links.append(chip("plus", "新段落 · " + (titles.get(id) ?? id), "報告中已標出這個新段落", id));
    for (const id of review.changed) links.append(chip("pencil", "已更新 · " + (titles.get(id) ?? id), "報告中已標出這個改過的段落", id));
    if (review.to && review.to !== review.from) {
      const change = el("span", "chip state-change");
      change.title = ticket.id + " 狀態變化";
      change.append(stateLabel(review.from), svgIcon("arrowRight", 11), stateLabel(review.to));
      links.append(change);
    }
    if (links.childElementCount) answer.append(links);
    strip.append(answer);
  }
  reply.append(strip);
  if (review.stage === "working" && ticket.reportPath && ticket.state === "執行中") {
    const update = el("div", "upd");
    update.append(svgIcon("refresh", 12), "報告更新中", el("span", "bar2"));
    update.lastElementChild!.append(el("i"));
    reply.append(update);
  }
}
