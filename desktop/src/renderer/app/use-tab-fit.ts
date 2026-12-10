import { useLayoutEffect, useRef, useState } from "react";
import { fitPinnedTabs } from "./tab-arrangement";

export function useTabFit() {
  const slot = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(Infinity);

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
      const widths = Array.from(samples!.children, (item) => item.getBoundingClientRect().width);
      setFit(fitPinnedTabs(widths, space, 2));
    }
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const item of [area, samples, buttons]) observer.observe(item);
    return () => observer.disconnect();
  });

  return { slot, ruler, controls, fit };
}
