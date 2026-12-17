import { useId } from "react";

import { cn } from "~/lib/utils";
import { BISCUIT_PATH } from "../T3Wordmark";
import { biscuitHoles, type SonderMarkState } from "./sonderMark.logic";

// The biscuit spans y 8..92 in BISCUIT_PATH's 100-unit box.
const BISCUIT_TOP = 8;
const BISCUIT_HEIGHT = 84;

/**
 * The agent-state mark, drawn as the biscuit like the boot screen: lit holes are plan progress,
 * pulsing holes mean working, and the biscuit fills from the bottom with context and lights fully
 * when the thread needs you.
 */
export function SonderMark({
  state,
  size,
  className,
}: {
  state: SonderMarkState;
  size: number;
  className?: string;
}) {
  const maskId = useId();
  const clipId = useId();
  const litCount = Math.min(8, Math.max(0, state.lit));
  const holes = biscuitHoles(size <= 32 ? "small" : "master");
  const fill = state.diamond === "on" ? 1 : state.diamondFill;
  const fillTop = BISCUIT_TOP + BISCUIT_HEIGHT * (1 - fill);

  return (
    <svg
      viewBox="0 0 100 100"
      width={size}
      height={size}
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={cn("shrink-0", className)}
      data-sonder-mark=""
      data-diamond={state.diamond}
      data-pulse={state.pulse ? "true" : "false"}
    >
      <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100">
        {/* oxlint-disable-next-line shadcn/no-raw-colors -- mask luminance: white keeps, black cuts */}
        <rect width="100" height="100" fill="#fff" />
        {holes.map((hole) => (
          // oxlint-disable-next-line shadcn/no-raw-colors -- mask luminance: black cuts the holes
          <circle key={`${hole.cx}-${hole.cy}`} cx={hole.cx} cy={hole.cy} r={hole.r} fill="#000" />
        ))}
      </mask>
      <g
        mask={`url(#${maskId})`}
        className={state.diamond === "warn" ? "text-warning-foreground" : undefined}
      >
        <path d={BISCUIT_PATH} className="fill-current opacity-25" />
        <clipPath id={clipId}>
          <rect x="0" y={fillTop} width="100" height="100" />
        </clipPath>
        {fill > 0 ? (
          <path d={BISCUIT_PATH} className="fill-current" clipPath={`url(#${clipId})`} />
        ) : null}
      </g>
      {holes.map((hole, index) => {
        const lit = index < litCount;
        const animated = state.pulse && (lit || litCount === 0);
        return (
          <circle
            key={`${hole.cx}-${hole.cy}`}
            cx={hole.cx}
            cy={hole.cy}
            r={hole.r}
            className={cn(
              "fill-current",
              !lit && "opacity-0",
              animated && "motion-safe:animate-status-pulse",
            )}
            style={animated ? { animationDelay: `${index * 120}ms` } : undefined}
            data-lit={lit ? "true" : "false"}
          />
        );
      })}
    </svg>
  );
}
