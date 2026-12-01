import { closeOpenBreaks, finalizeShiftHours } from "@/lib/breaks";
import { localShiftEndToUTC, toLocalDateStr } from "@/lib/timezone";

// Fallback only — every store should carry its own timezone (Store.timezone).
const FALLBACK_TZ = "America/Chicago";

export interface ClosableAssignment {
    id: string;
    jobId: string;
    date: Date | null;
    clockIn: Date | null;
    customStartTimeStr?: string | null;
    customEndTimeStr?: string | null;
    job: { startTimeStr: string; endTimeStr: string; store?: { timezone?: string | null } | null };
    breakOverrideMinutes?: number | null;
    breaks: { id: string; startTime: Date }[];
}

/**
 * When a clocked-in shift should end, as a UTC instant, in its store's own timezone.
 * If the schedule puts the end at or before clock-in (data error), falls back to
 * clockIn + scheduled duration so the shift never ends before it started.
 */
export function scheduledShiftEnd(a: ClosableAssignment): Date {
    const tz = a.job.store?.timezone || FALLBACK_TZ;
    const startTimeStr = a.customStartTimeStr ?? a.job.startTimeStr;
    const endTimeStr = a.customEndTimeStr ?? a.job.endTimeStr;
    const shiftDateStr = a.date
        ? new Date(a.date).toISOString().split("T")[0]
        : toLocalDateStr(new Date(a.clockIn!), tz);

    const scheduled = localShiftEndToUTC(shiftDateStr, startTimeStr, endTimeStr, tz);
    if (a.clockIn && scheduled.getTime() <= a.clockIn.getTime()) {
        const [sH, sM] = startTimeStr.split(":").map(Number);
        const [eH, eM] = endTimeStr.split(":").map(Number);
        const durationMins = ((eH * 60 + eM) - (sH * 60 + sM) + 1440) % 1440;
        return new Date(a.clockIn.getTime() + durationMins * 60 * 1000);
    }
    return scheduled;
}

/**
 * Clocks a shift out at `at` inside an existing transaction: closes any open break,
 * stamps clockOut + workedHours (break rule and any admin override applied, see breaks.ts),
 * and moves the shift and its job to RECAP_PENDING. Shared by the auto-clockout cron and
 * account deactivation so both compute hours the same way.
 */
export async function closeOutAssignment(tx: any, a: ClosableAssignment, at: Date): Promise<number> {
    await closeOpenBreaks(tx, a.id, at);
    const { workedHours, breakTimeMinutes } = await finalizeShiftHours(tx, {
        id: a.id,
        clockIn: a.clockIn!,
        clockOut: at,
        breakOverrideMinutes: a.breakOverrideMinutes,
    });

    await tx.jobAssignment.update({
        where: { id: a.id },
        data: { clockOut: at, workedHours, breakTimeMinutes, status: "RECAP_PENDING" }
    });

    await tx.job.update({
        where: { id: a.jobId },
        data: { status: "RECAP_PENDING" }
    });

    return workedHours;
}
