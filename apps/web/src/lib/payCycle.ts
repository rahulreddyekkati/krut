import { COMPANY_TZ, toLocalDateStr } from "@/lib/timezone";

// Semi-monthly pay cycles (1st–15th, 16th–last day) as YYYY-MM-DD strings. Pure — safe to
// import from client components. Used by the payroll lock (apps/web/src/lib/payrollLock.ts).


export interface Cycle {
    start: string; // YYYY-MM-DD
    end: string;   // YYYY-MM-DD
}

const pad = (n: number) => String(n).padStart(2, "0");

export function cycleForDay(day: string): Cycle {
    const [y, m, d] = day.split("-").map(Number);
    if (d <= 15) return { start: `${y}-${pad(m)}-01`, end: `${y}-${pad(m)}-15` };
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return { start: `${y}-${pad(m)}-16`, end: `${y}-${pad(m)}-${pad(last)}` };
}

export function nextCycle(c: Cycle): Cycle {
    const [y, m, d] = c.start.split("-").map(Number);
    if (d === 1) return cycleForDay(`${y}-${pad(m)}-16`);
    const next = new Date(Date.UTC(y, m, 1)); // m is 1-based, so this is the 1st of next month
    return cycleForDay(`${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-01`);
}

export const cycleKey = (c: Cycle) => `${c.start}|${c.end}`;

// "Sep 16–30, 2026"
export function cycleLabel(c: Cycle): string {
    const [y, m, sd] = c.start.split("-").map(Number);
    const ed = Number(c.end.slice(8, 10));
    const month = new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-US", { month: "short", timeZone: "UTC" });
    return `${month} ${sd}–${ed}, ${y}`;
}

// A cycle can only be locked once its last day is over. Pay-cycle boundaries are company
// time (see COMPANY_TZ) — at 8pm Central on the 15th the server's UTC clock already says
// the 16th, but the 1st–15th is not over yet.
export function cycleHasEnded(c: Cycle, now: Date = new Date()): boolean {
    return toLocalDateStr(now, COMPANY_TZ) > c.end;
}
