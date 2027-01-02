import { useNavigate } from "@tanstack/react-router";
import {
  type CreditBalance,
  creditRemainingPercent,
  creditWindow,
  paceOf,
  paceRemainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages, plural, part } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import { PaceIcon, usePaceMark } from "./UsageLimits";

/** Prepaid credits. The bar and reset need what the user set in the MCP server's settings. */
export function CreditBalanceSection({
  balance,
  now,
}: {
  readonly balance: CreditBalance;
  readonly now: number;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const { remaining, allowance } = balance;
  const monthlyLimit = allowance?.monthlyLimit;
  const percent = creditRemainingPercent(balance);
  const shown = percent === null ? null : usageLimitDisplayPercent(percent, showUsed);
  const window = creditWindow(balance, now);
  const resetsIn = formatResetsIn(window, now, m);
  const pace = shown === null ? null : paceOf(window, now);
  const timeLeft = paceRemainingPercent(window, now);
  const [barRef, paceMark] = usePaceMark(
    timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed),
  );
  const amount =
    monthlyLimit === undefined || remaining > monthlyLimit
      ? gt`${plural({ count: remaining }, { one: part`${{ count: remaining }} credit left`, other: part`${{ count: remaining }} credits left` })}`
      : gt`${{ remaining }} of ${{ limit: monthlyLimit }} credits left`;
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-baseline gap-2 text-sm">
        <h2 className="font-medium text-foreground">{balance.label}</h2>
        {balance.plan ? <span className="text-muted-foreground">{balance.plan}</span> : null}
      </div>
      <div className="grid items-center gap-x-6 gap-y-3 rounded-lg border border-border/60 p-4 md:grid-cols-[11rem_minmax(0,1fr)_auto]">
        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium text-foreground">
            <T>Monthly credits</T>
          </span>
          {shown === null ? null : (
            <span className="flex items-baseline gap-2">
              <span className="text-3xl font-semibold text-foreground tabular-nums">{shown}%</span>
              <span className="text-sm text-muted-foreground">
                {showUsed ? (
                  <T context="consumed usage percentage">used</T>
                ) : (
                  <T context="remaining usage percentage">left</T>
                )}
              </span>
              {pace ? <PaceIcon pace={pace} /> : null}
            </span>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-1.5">
          {shown === null ? null : (
            <div
              ref={barRef}
              role="img"
              aria-label={amount}
              className="relative h-5 overflow-hidden rounded-md bg-foreground/8 md:h-8"
            >
              <div className="h-full bg-foreground/35" style={{ width: `${shown}%` }} />
              {paceMark ? (
                <span
                  className="absolute inset-y-0 flex w-1.5 -translate-x-1/2 justify-center bg-background py-0.5"
                  style={paceMark.tick}
                >
                  <span className="w-0.5 rounded-full bg-foreground" />
                </span>
              ) : null}
            </div>
          )}
          <span className="flex flex-wrap justify-between gap-x-4 text-xs text-muted-foreground tabular-nums">
            <span>{amount}</span>
            {resetsIn === null ? null : <span>{resetsIn}</span>}
          </span>
        </div>
        <Button
          size="xs"
          variant="outline"
          onClick={() =>
            void navigate({
              to: "/settings/tools",
              search: {
                machine: balance.environmentId,
                project: undefined,
                checkout: undefined,
                server: balance.server,
              },
            })
          }
        >
          <T>Configure</T>
        </Button>
      </div>
    </section>
  );
}
