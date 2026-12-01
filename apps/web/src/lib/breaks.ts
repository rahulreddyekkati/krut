// Break deduction — the one place unpaid break time is decided. Every path that turns clock
// times into worked hours (worker clock-out, timeclock's stale-shift auto clock-out, the
// legacy per-job clock-out, admin manual clock-out, the auto clock-out cron, deactivation,
// recap approval, paper recaps, and the payroll fallback in lib/payroll.ts) goes through
// computeShiftWorkedHours below.
//
// Rule (per shift):
//   - Each Break is clamped to [clockIn, clockOut]. An open break ends at clockOut; a break
//     that starts at or after clockOut counts 0 and can never be negative.
//   - Overlapping breaks are counted once (two "left the store" events that raced each other
//     create two open breaks covering the same time — the worker was away once, not twice).
//   - The first BREAK_ALLOWANCE_MINUTES of break per shift are paid; only the rest is deducted.
//   - An admin break override (JobAssignment.breakOverrideMinutes, entered on a paper recap)
//     replaces the computed deduction entirely. It is final: no allowance on top of it.
//   - Worked hours are rounded to 2 decimals only at the very end.
//
// The Break rows are the source of truth. JobAssignment.breakTimeMinutes is only a display
// cache of the deducted minutes (see breakCacheMinutes) and is never read back into hours.

export const BREAK_ALLOWANCE_MINUTES = 15;

export interface BreakSpan {
    startTime: Date | string;
    endTime: Date | string | null;
}

export interface BreakDeduction {
    totalBreakSeconds: number; // break time inside the shift, overlaps merged
    deductedSeconds: number;   // what comes off worked time
}

const ms = (d: Date | string) => new Date(d).getTime();

export function computeBreakDeduction(
    breaks: BreakSpan[] | null | undefined,
    clockIn: Date | string,
    clockOut: Date | string,
    allowanceMinutes: number = BREAK_ALLOWANCE_MINUTES
): BreakDeduction {
    const inMs = ms(clockIn);
    const outMs = ms(clockOut);
    if (!(outMs > inMs)) return { totalBreakSeconds: 0, deductedSeconds: 0 };

    const spans = (breaks || [])
        .map((b) => {
            const start = Math.max(ms(b.startTime), inMs);
            const end = Math.min(b.endTime == null ? outMs : ms(b.endTime), outMs);
            return [start, end] as const;
        })
        .filter(([s, e]) => e > s)
        .sort((a, b) => a[0] - b[0]);

    let totalMs = 0;
    let curStart = -Infinity, curEnd = -Infinity;
    for (const [s, e] of spans) {
        if (s > curEnd) {
            if (curEnd > curStart) totalMs += curEnd - curStart;
            curStart = s;
            curEnd = e;
        } else if (e > curEnd) {
            curEnd = e;
        }
    }
    if (curEnd > curStart) totalMs += curEnd - curStart;

    const totalBreakSeconds = totalMs / 1000;
    return { totalBreakSeconds, deductedSeconds: Math.max(0, totalBreakSeconds - allowanceMinutes * 60) };
}

export interface ShiftForHours {
    clockIn: Date | string;
    clockOut: Date | string;
    breaks?: BreakSpan[] | null;
    breakOverrideMinutes?: number | null;
}

/** Deducted seconds for a shift: the admin override when set, else the computed rule. */
export function shiftDeductionSeconds(s: ShiftForHours): number {
    if (s.breakOverrideMinutes != null) return Math.max(0, s.breakOverrideMinutes * 60);
    return computeBreakDeduction(s.breaks, s.clockIn, s.clockOut).deductedSeconds;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Worked hours for a finished shift, rounded to 2 decimals (the only rounding step). */
export function computeShiftWorkedHours(s: ShiftForHours): number {
    const grossSeconds = (ms(s.clockOut) - ms(s.clockIn)) / 1000;
    return round2(Math.max(0, grossSeconds - shiftDeductionSeconds(s)) / 3600);
}

/** Value for the JobAssignment.breakTimeMinutes display cache (an Int column). */
export function breakCacheMinutes(deductedSeconds: number): number {
    return Math.round(deductedSeconds / 60);
}

// ─── Database helpers (take a Prisma client or transaction) ─────────────────────

type BreakDb = {
    break: {
        findMany: (args: any) => Promise<{ id: string; startTime: Date; endTime: Date | null }[]>;
        update: (args: any) => Promise<unknown>;
    };
};

/**
 * Closes EVERY open break on the assignment at `at` (normally the clock-out time). A break
 * that started after `at` is closed as zero-length at its own start, never negative.
 */
export async function closeOpenBreaks(db: BreakDb, assignmentId: string, at: Date): Promise<void> {
    const open = await db.break.findMany({ where: { assignmentId, endTime: null } });
    for (const b of open) {
        const end = new Date(Math.max(at.getTime(), b.startTime.getTime()));
        await db.break.update({
            where: { id: b.id },
            data: { endTime: end, durationMins: (end.getTime() - b.startTime.getTime()) / 60000 },
        });
    }
}

/**
 * Worked hours + break cache for a shift, read from its Break rows. Call after
 * closeOpenBreaks so open breaks are already ended at the clock-out.
 */
export async function finalizeShiftHours(
    db: BreakDb,
    shift: { id: string; clockIn: Date; clockOut: Date; breakOverrideMinutes?: number | null }
): Promise<{ workedHours: number; breakTimeMinutes: number }> {
    const breaks = await db.break.findMany({ where: { assignmentId: shift.id } });
    const s = { clockIn: shift.clockIn, clockOut: shift.clockOut, breaks, breakOverrideMinutes: shift.breakOverrideMinutes ?? null };
    return {
        workedHours: computeShiftWorkedHours(s),
        breakTimeMinutes: breakCacheMinutes(shiftDeductionSeconds(s)),
    };
}
