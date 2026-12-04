import { useContext, useId, useState } from "react";
import { StatCardChartHeight } from "@infisical/cipher/ui/stat-card";

const CELL = 4;
const DOT = 3;
const HEADROOM = 12;
const FOOTROOM = 6;
const MIN_SPAN = 0.2;
const BAYER = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5]
];

const number = new Intl.NumberFormat();

export const HalftoneSparkline = ({
  data,
  label,
  color
}: {
  data: readonly number[];
  label: string;
  color: string;
}) => {
  const height = useContext(StatCardChartHeight);
  const clipId = `halftone-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [width, setWidth] = useState(0);
  const measure = (node: HTMLDivElement | null) => {
    if (!node) return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    observer.observe(node);
    return () => observer.disconnect();
  };

  const max = Math.max(...data);
  const min = Math.min(...data);
  const plot = height - HEADROOM - FOOTROOM;
  const span = Math.max(max - min, Math.abs(max) * MIN_SPAN, 1);
  const floor = Math.max(0, (max + min) / 2 - span / 2);
  const points = data.map((value, index) => [
    (index / Math.max(1, data.length - 1)) * width,
    HEADROOM + (1 - (value - floor) / span) * plot
  ]);
  const line = points
    .map(([x, y], index) => `${index ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`)
    .join("");
  const area = `${line}L${width} ${height}L0 ${height}Z`;

  const dots: string[] = [];
  for (let row = 0; row * CELL < height; row += 1) {
    const strength = Math.max(0, 1 - (row * CELL - HEADROOM) / (height - HEADROOM)) ** 1.5;
    for (let column = 0; column * CELL < width; column += 1) {
      if (strength * 16 > BAYER[row % 4][column % 4] + 0.5)
        dots.push(`M${column * CELL} ${row * CELL}h${DOT}v${DOT}h-${DOT}z`);
    }
  }

  return (
    <div
      ref={measure}
      role="img"
      aria-label={`${label}: ${number.format(data[0] ?? 0)} to ${number.format(data.at(-1) ?? 0)}, low ${number.format(min)}, high ${number.format(max)}`}
      className="h-full w-full"
    >
      {width > 0 && (
        <svg width={width} height={height} aria-hidden="true">
          <defs>
            <clipPath id={clipId}>
              <path d={area} />
            </clipPath>
          </defs>
          <path
            d={dots.join("")}
            fill={color}
            opacity="var(--cipher-halftone-peak)"
            clipPath={`url(#${clipId})`}
          />
          <path d={line} fill="none" stroke={color} strokeWidth={1.6} strokeLinejoin="round" />
        </svg>
      )}
    </div>
  );
};
