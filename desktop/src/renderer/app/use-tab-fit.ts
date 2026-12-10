import { useLayoutEffect, useRef, useState } from "react";
import { fitTabBar } from "./tab-arrangement";

export function useTabFit(current: string) {
  const slot = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<{ count: number; activeWidth: number | null }>({ count: Infinity, activeWidth: null });

  useLayoutEffect(() => {
    const area = slot.current;
    const samples = ruler.current;
    const buttons = controls.current;
    if (!area || !samples || !buttons) return;
    function measure() {
      const width = area!.getBoundingClientRect().width;
      if (!width) return;
      // Border and padding take 6 px in total. Reserve the measured controls and the track gap.
      const space = width - buttons!.getBoundingClientRect().width - 8;
      const items = Array.from(samples!.children);
      const widths = items.map((item) => item.getBoundingClientRect().width);
      const next = fitTabBar(widths, space, 2, items.findIndex((item) => item.getAttribute("data-sample") === current));
      setFit((prior) => prior.count === next.count && prior.activeWidth === next.activeWidth ? prior : next);
    }
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const item of [area, samples, buttons]) observer.observe(item);
    return () => observer.disconnect();
  });

  return { slot, ruler, controls, fit };
}
