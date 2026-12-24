import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "~/lib/contextWindow";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "../../state/server";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  ContextBreakdownPopup,
  LIMIT_LEVEL_TEXT,
  PlanLimitsSection,
} from "./ContextBreakdownPopup";
import { bindingLimitWindow, limitLevel, planLimitWindows } from "./contextBreakdown.logic";

/** Primitives only, so a token tick that does not move the percent leaves the composer alone. */
export interface ComposerContextUsage {
  readonly percent: number;
  readonly usedTokens: number;
  readonly maxTokens: number;
  readonly costAmount: number | null;
  readonly costCurrency: string | null;
  readonly autoCompactThreshold: number | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly providerInstanceId: ProviderInstanceId | null;
}

/** The binding plan limit as primitives, so a provider refresh that leaves it alone does not re-render. */
function useBindingLimit(
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId | null,
): { percent: number | null; label: string | null } {
  const bindingWindow = (providers: ReadonlyArray<ServerProvider> | null | undefined) =>
    bindingLimitWindow(
      planLimitWindows(providers?.find((entry) => entry.instanceId === instanceId)),
    );
  const percent = useAtomValue(serverEnvironment.providersValueAtom(environmentId), (providers) => {
    const window = bindingWindow(providers);
    return window ? Math.round(window.usedPercent) : null;
  });
  const label = useAtomValue(
    serverEnvironment.providersValueAtom(environmentId),
    (providers) => bindingWindow(providers)?.label ?? null,
  );
  return { percent, label };
}

function LimitRing({ usedPercent, className }: { usedPercent: number; className?: string }) {
  const circumference = 2 * Math.PI * 6;
  return (
    <svg
      viewBox="0 0 16 16"
      className={cn(
        "size-3.5 shrink-0 -rotate-90",
        LIMIT_LEVEL_TEXT[limitLevel(usedPercent)],
        className,
      )}
      aria-hidden="true"
    >
      <circle
        cx="8"
        cy="8"
        r="6"
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.2}
        strokeWidth="2.2"
      />
      <circle
        cx="8"
        cy="8"
        r="6"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeDasharray={`${(Math.max(0, Math.min(100, usedPercent)) / 100) * circumference} ${circumference}`}
      />
    </svg>
  );
}

export function ComposerContextChip({
  usage,
  size,
}: {
  usage: ComposerContextUsage;
  size: "sm" | "xs";
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [open, setOpen] = useState(false);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const { percent, costAmount, costCurrency } = usage;
  const { percent: limitPercent, label: limitLabel } = useBindingLimit(
    usage.environmentId,
    usage.providerInstanceId,
  );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip disabled={open}>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <button
                  type="button"
                  data-composer-context-chip
                  aria-label={gt`Context: ${{ used: percent }}% used, open breakdown`}
                  className={cn(
                    "ms-1.5 inline-flex shrink-0 cursor-pointer items-center px-1 tabular-nums",
                    size === "xs" ? "text-xs" : "text-sm",
                    percent >= 80 ? "text-warning-foreground" : "text-muted-foreground",
                  )}
                />
              }
            />
          }
        >
          {limitPercent !== null ? <LimitRing usedPercent={limitPercent} className="me-1" /> : null}
          {gt`${{ percent }}%`}
        </TooltipTrigger>
        <TooltipPopup>
          <div className="flex flex-col">
            <span>{gt`Context: ${{ used: percent }}% used`}</span>
            <span className="text-muted-foreground">
              {gt`${{ used: formatContextWindowTokens(usage.usedTokens, locale) }} of ${{ max: formatContextWindowTokens(usage.maxTokens, locale) }} tokens`}
            </span>
            {limitPercent !== null ? (
              <span className="text-muted-foreground">
                {showUsed
                  ? gt`${{ label: limitLabel }}: ${{ used: limitPercent }}% used`
                  : gt`${{ label: limitLabel }}: ${{ remaining: 100 - limitPercent }}% left`}
              </span>
            ) : null}
            {costAmount !== null && costCurrency !== null ? (
              <span className="text-muted-foreground">
                {gt`Cost: ${{ cost: `${costAmount.toFixed(2)} ${costCurrency}` }}`}
              </span>
            ) : null}
          </div>
        </TooltipPopup>
      </Tooltip>
      <PopoverPopup side="top" align="end" padding="compact">
        <ContextBreakdownPopup
          usedTokens={usage.usedTokens}
          maxTokens={usage.maxTokens}
          autoCompactThreshold={usage.autoCompactThreshold}
          environmentId={usage.environmentId}
          threadId={usage.threadId}
          workspaceRoot={usage.workspaceRoot}
          providerInstanceId={usage.providerInstanceId}
        />
      </PopoverPopup>
    </Popover>
  );
}

function LimitChipPopup({
  environmentId,
  instanceId,
}: {
  environmentId: EnvironmentId;
  instanceId: ProviderInstanceId;
}) {
  const provider = useAtomValue(serverEnvironment.providersValueAtom(environmentId))?.find(
    (entry) => entry.instanceId === instanceId,
  );
  return (
    <div className="w-72 text-xs">
      <PlanLimitsSection provider={provider} />
    </div>
  );
}

/** The plan usage ring alone, for threads whose provider reports no context window yet. */
export function ComposerLimitChip({
  environmentId,
  instanceId,
  size,
}: {
  environmentId: EnvironmentId;
  instanceId: ProviderInstanceId;
  size: "sm" | "xs";
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const { percent, label } = useBindingLimit(environmentId, instanceId);
  if (percent === null) return null;
  const summary = showUsed
    ? gt`${{ label }}: ${{ used: percent }}% used`
    : gt`${{ label }}: ${{ remaining: 100 - percent }}% left`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip disabled={open}>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <button
                  type="button"
                  data-composer-limit-chip
                  aria-label={summary}
                  className={cn(
                    "ms-1.5 inline-flex shrink-0 cursor-pointer items-center px-1",
                    size === "xs" ? "h-6" : "h-7",
                  )}
                />
              }
            />
          }
        >
          <LimitRing usedPercent={percent} />
        </TooltipTrigger>
        <TooltipPopup>{summary}</TooltipPopup>
      </Tooltip>
      <PopoverPopup side="top" align="end" padding="compact">
        <LimitChipPopup environmentId={environmentId} instanceId={instanceId} />
      </PopoverPopup>
    </Popover>
  );
}
