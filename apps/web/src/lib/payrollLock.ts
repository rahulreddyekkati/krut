// Payroll lock & prior-period adjustments.
//
// Marking a worker paid for a cycle (PayrollPayment) LOCKS it: the cycle's report becomes
// the frozen snapshot stored in PayrollPaymentLine, and its totals never change again.
// Anything that later changes what a shift in a locked cycle is worth — a retroactive rate
// change, a late recap, a late approval, a shift added/edited/removed, a recap rejected — is
// never applied to that cycle. It is carried into the worker's next open cycle as an
// adjustment.
//
// There is no per-scenario bookkeeping. For every shift in a locked cycle this computes
//     owed now − already paid (every line ever frozen for that shift, in any cycle)
// and turns a non-zero difference into adjustment lines. The same rule covers all four
// spec scenarios plus every reduction, and it can never carry the same amount twice: once
// an adjustment is frozen into the next locked cycle it becomes part of "already paid".
//
// Which cycle a shift belongs to is decided exactly as the reports decide it — its `date`
// marker (the store-local day it started; an overnight shift that starts on the 15th stays
// in the 1st–15th), else the market-local day of its clock-in (shiftDayKey). Never by when
// the recap was submitted or approved.
//
// Payments that predate this feature have no snapshot lines ("legacy"): they still count as
// locked, but are never diffed — there is no record of what each shift was paid.

import prisma from "@/lib/prisma";
import {
    computeBonus,
    computeReimbursementAndBottles,
    computeWorkedHours,
    rawWorkedHours,
    shiftDayKey,
    type PayrollAssignmentLike,
} from "@/lib/payroll";
import { buildRateResolver, getWorkerRate } from "@/lib/payRate";
import { COMPANY_TZ, resolveStoreTimezone } from "@/lib/timezone";

// Cycle math lives in payCycle.ts (no Prisma import, so client components can use it).
import { type Cycle, cycleForDay, nextCycle, cycleKey, cycleLabel } from "@/lib/payCycle";
export { type Cycle, cycleForDay, nextCycle, cycleKey, cycleLabel, cycleHasEnded } from "@/lib/payCycle";

// ─── Money ─────────────────────────────────────────────────────────────────────

const round2 = (n: number) => Math.round(n * 100) / 100;
const isZero = (n: number) => Math.abs(n) < 0.005;
const money = (n: number) => `$${Math.abs(n).toFixed(2)}`;
// "9/16/2026" — a YYYY-MM-DD calendar day, no timezone involved
const fmtDay = (day: string) => {
    const [y, m, d] = day.split("-").map(Number);
    return `${m}/${d}/${y}`;
};
// "10/1/2026" — the company-local day of a real instant
export const fmtInstantDay = (dt: Date) =>
    dt.toLocaleDateString("en-US", { timeZone: COMPANY_TZ, month: "numeric", day: "numeric", year: "numeric" });

export interface ShiftPay {
    assignmentId: string;
    shiftDate: string;
    hours: number;
    rate: number;
    wage: number;
    bonus: number;
    reimbursement: number;
}

// What a shift is worth in its own (open) cycle: the same figures every pay report shows,
// with incomplete-recap hours withheld.
export function priceShift(a: PayrollAssignmentLike & { id: string }, shiftDate: string, rate: number): ShiftPay {
    const hours = computeWorkedHours(a, { withholdIncomplete: true });
    return {
        assignmentId: a.id,
        shiftDate,
        hours: round2(hours),
        rate,
        wage: round2(hours * rate),
        bonus: round2(computeBonus(a)),
        reimbursement: round2(computeReimbursementAndBottles(a).reimbursement),
    };
}

// ─── Diff ──────────────────────────────────────────────────────────────────────

export type AdjType = "RATE_CHANGE" | "LATE_RECAP" | "LATE_APPROVAL" | "MANUAL_SHIFT" | "CORRECTION";

export const ADJ_TYPE_LABEL: Record<AdjType, string> = {
    RATE_CHANGE: "Rate change",
    LATE_RECAP: "Late recap",
    LATE_APPROVAL: "Late approval",
    MANUAL_SHIFT: "Added shift",
    CORRECTION: "Correction",
};

// A frozen line as stored. For RATE_CHANGE lines `hours` is the hours the new rate was
// applied to (for display), not a change in hours — it's excluded when summing paid hours.
export interface PaidLine {
    assignmentId: string;
    shiftDate: string;
    sourcePeriodStart: string;
    sourcePeriodEnd: string;
    kind: string;
    adjType: string | null;
    hours: number;
    rate: number;
    wage: number;
    bonus: number;
    reimbursement: number;
    createdAt: Date;
}

// A shift that is in one of the worker's locked (snapshotted) cycles right now.
export interface CurrentShift {
    shiftDate: string;
    rawHours: number;   // clock hours, before any recap hold-back
    rate: number;       // rate in effect on the shift date, as of now
    bonus: number;
    reimbursement: number; // approved reimbursement only
    createdAt: Date;
    recap: { status: string; submittedAt: Date | null; approvedAt: Date | null } | null;
    // The PayRateHistory row that sets `rate` (for the "changed from … effective …" reason).
    rateRow: { effectiveFrom: Date; createdAt: Date } | null;
}

export interface AdjustmentLine {
    assignmentId: string;
    shiftDate: string;
    sourcePeriodStart: string;
    sourcePeriodEnd: string;
    adjType: AdjType;
    hours: number;
    rate: number;
    oldRate: number | null;
    wage: number;
    bonus: number;
    reimbursement: number;
    amount: number;
    reason: string;
    changedAt: Date | null;
}

export interface DiffInput {
    paidLines: PaidLine[];
    current: Map<string, CurrentShift>;
    lockedAt: Map<string, Date>;        // cycleKey → when that cycle was locked
    lastChangeAt?: Map<string, Date>;   // assignmentId → latest audit-log change (fallback date)
}

export function diffAdjustments({ paidLines, current, lockedAt, lastChangeAt }: DiffInput): AdjustmentLine[] {
    const linesById = new Map<string, PaidLine[]>();
    for (const l of paidLines) {
        if (!linesById.has(l.assignmentId)) linesById.set(l.assignmentId, []);
        linesById.get(l.assignmentId)!.push(l);
    }

    const ids = new Set([...linesById.keys(), ...current.keys()]);
    const out: AdjustmentLine[] = [];

    for (const id of ids) {
        const lines = (linesById.get(id) || []).sort((a, b) =>
            a.kind === b.kind ? a.createdAt.getTime() - b.createdAt.getTime() : a.kind === "CURRENT" ? -1 : 1
        );
        const cur = current.get(id) || null;
        const source: Cycle = lines.length
            ? { start: lines[0].sourcePeriodStart, end: lines[0].sourcePeriodEnd }
            : cycleForDay(cur!.shiftDate);
        const shiftDate = lines.length ? lines[0].shiftDate : cur!.shiftDate;
        const locked = lockedAt.get(cycleKey(source)) ?? new Date(0);
        const after = `after the ${cycleLabel(source)} cycle was paid`;
        const base = { assignmentId: id, shiftDate, sourcePeriodStart: source.start, sourcePeriodEnd: source.end };
        const push = (l: Omit<AdjustmentLine, keyof typeof base | "amount">) => {
            const line = {
                ...base,
                ...l,
                hours: round2(l.hours),
                wage: round2(l.wage),
                bonus: round2(l.bonus),
                reimbursement: round2(l.reimbursement),
            };
            out.push({ ...line, amount: round2(line.wage + line.bonus + line.reimbursement) });
        };

        // Never paid: the shift landed in a locked cycle after it was locked.
        if (lines.length === 0) {
            if (!cur) continue;
            // Same hold-back as an open cycle: no hours without a submitted recap.
            const hours = cur.recap && cur.recap.status !== "REJECTED" ? cur.rawHours : 0;
            const wage = hours * cur.rate;
            if (isZero(wage + cur.bonus + cur.reimbursement)) continue;
            push({
                adjType: "MANUAL_SHIFT",
                hours,
                rate: cur.rate,
                oldRate: null,
                wage,
                bonus: cur.bonus,
                reimbursement: cur.reimbursement,
                reason: `Shift on ${fmtDay(shiftDate)} was added to the ${cycleLabel(source)} cycle after it was paid` +
                    (hours > 0 ? `; ${hours.toFixed(2)} hrs at ${money(cur.rate)}/hr.` : "."),
                changedAt: cur.createdAt,
            });
            continue;
        }

        let paidHours = 0, paidWage = 0, paidBonus = 0, paidReimb = 0;
        for (const l of lines) {
            if (l.adjType !== "RATE_CHANGE") paidHours += l.hours;
            paidWage += l.wage;
            paidBonus += l.bonus;
            paidReimb += l.reimbursement;
        }
        // Every adjustment re-prices all paid hours at the rate then in effect, so the last
        // line's rate is the rate everything paid so far was paid at.
        const paidRate = lines[lines.length - 1].rate;

        // Owed now. A missing recap only blocks hours that were never paid — it doesn't claw
        // back hours already paid. A rejected recap does (the admin's explicit call).
        let owedHours = 0;
        if (cur) {
            if (cur.recap?.status === "REJECTED") owedHours = 0;
            else if (!cur.recap) owedHours = paidHours > 0 ? cur.rawHours : 0;
            else owedHours = cur.rawHours;
        }
        const rateNow = cur ? cur.rate : paidRate;
        const owedWage = owedHours * rateNow;
        const owedBonus = cur ? cur.bonus : 0;
        const owedReimb = cur ? cur.reimbursement : 0;
        const fallbackDate = lastChangeAt?.get(id) ?? null;

        if (!cur) {
            if (isZero(paidWage + paidBonus + paidReimb)) continue;
            push({
                adjType: "CORRECTION",
                hours: -paidHours,
                rate: paidRate,
                oldRate: null,
                wage: -paidWage,
                bonus: -paidBonus,
                reimbursement: -paidReimb,
                reason: `Shift on ${fmtDay(shiftDate)} was removed or moved out of the ${cycleLabel(source)} cycle ${after}; the amount already paid is deducted.`,
                changedAt: fallbackDate,
            });
            continue;
        }

        // 1. Rate re-pricing of hours already paid.
        const ratePart = paidHours > 0 && Math.abs(rateNow - paidRate) > 0.00001 ? paidHours * (rateNow - paidRate) : 0;
        if (!isZero(ratePart)) {
            const eff = cur.rateRow ? fmtDay(cur.rateRow.effectiveFrom.toISOString().slice(0, 10)) : null;
            const on = cur.rateRow ? ` on ${fmtInstantDay(cur.rateRow.createdAt)}` : "";
            push({
                adjType: "RATE_CHANGE",
                hours: paidHours,
                rate: rateNow,
                oldRate: paidRate,
                wage: ratePart,
                bonus: 0,
                reimbursement: 0,
                reason: `Pay rate changed from ${money(paidRate)} to ${money(rateNow)}` +
                    (eff ? ` (effective ${eff})` : "") + `${on}, ${after}.`,
                changedAt: cur.rateRow?.createdAt ?? fallbackDate,
            });
        }

        // 2. Hours (and bonus) changes, priced at the rate in effect on the shift date.
        const hoursDelta = owedHours - paidHours;
        const hoursWage = owedWage - paidWage - ratePart;
        const bonusDelta = owedBonus - paidBonus;
        if (!isZero(hoursDelta) || !isZero(hoursWage) || !isZero(bonusDelta)) {
            const submitted = cur.recap?.submittedAt ?? null;
            const lateRecap = hoursDelta > 0 && isZero(paidHours) && !!submitted && submitted > locked;
            let reason: string;
            let changedAt: Date | null = fallbackDate;
            if (lateRecap) {
                reason = `Recap submitted on ${fmtInstantDay(submitted!)}, ${after}; ${owedHours.toFixed(2)} hrs paid at ${money(rateNow)}/hr, the rate on ${fmtDay(shiftDate)}.`;
                changedAt = submitted;
            } else {
                const parts: string[] = [];
                if (!isZero(hoursDelta)) {
                    parts.push(cur.recap?.status === "REJECTED"
                        ? `Recap rejected ${after}; ${paidHours.toFixed(2)} hrs withheld until a new recap is approved`
                        : `Worked hours changed from ${paidHours.toFixed(2)} to ${owedHours.toFixed(2)} ${after}`);
                }
                if (!isZero(bonusDelta)) parts.push(`Bonus changed from ${money(paidBonus)} to ${money(owedBonus)} ${after}`);
                if (parts.length === 0) parts.push(`Pay recalculated ${after}`);
                reason = parts.join("; ") + ".";
            }
            push({
                adjType: lateRecap ? "LATE_RECAP" : "CORRECTION",
                hours: hoursDelta,
                rate: rateNow,
                oldRate: null,
                wage: hoursWage,
                bonus: bonusDelta,
                reimbursement: 0,
                reason,
                changedAt,
            });
        }

        // 3. Reimbursement changes.
        const reimbDelta = owedReimb - paidReimb;
        if (!isZero(reimbDelta)) {
            const approved = cur.recap?.approvedAt ?? null;
            const lateApproval = reimbDelta > 0 && cur.recap?.status === "APPROVED" && !!approved && approved > locked;
            push({
                adjType: lateApproval ? "LATE_APPROVAL" : "CORRECTION",
                hours: 0,
                rate: rateNow,
                oldRate: null,
                wage: 0,
                bonus: 0,
                reimbursement: reimbDelta,
                reason: lateApproval
                    ? `Recap approved on ${fmtInstantDay(approved!)}, ${after}; reimbursement of ${money(reimbDelta)} added.`
                    : `Reimbursement changed from ${money(paidReimb)} to ${money(owedReimb)} ${after}.`,
                changedAt: lateApproval ? approved : fallbackDate,
            });
        }
    }

    return out.sort((a, b) => a.shiftDate.localeCompare(b.shiftDate) || a.adjType.localeCompare(b.adjType));
}

export interface AdjustmentTotals {
    wage: number;   // wage + bonus deltas (taxable)
    reimb: number;
    hours: number;
}

export function sumAdjustments(lines: Pick<AdjustmentLine, "adjType" | "hours" | "wage" | "bonus" | "reimbursement">[]): AdjustmentTotals {
    let wage = 0, reimb = 0, hours = 0;
    for (const l of lines) {
        wage += l.wage + l.bonus;
        reimb += l.reimbursement;
        if (l.adjType !== "RATE_CHANGE") hours += l.hours;
    }
    return { wage: round2(wage), reimb: round2(reimb), hours: round2(hours) };
}

// For display: the spec shows a retroactive rate change as one line per source cycle
// ("Rate adjustment, Sep 16–30 cycle: 50.94 hrs × $5.00 difference = $254.70"), not one per
// shift. Rate-change lines from the same cycle, old/new rate, and change date are merged;
// everything else stays per shift.
export interface DisplayAdjustment extends AdjustmentLine {
    shiftDateEnd: string; // == shiftDate unless merged
}

export function groupAdjustmentsForDisplay(lines: AdjustmentLine[]): DisplayAdjustment[] {
    const out: DisplayAdjustment[] = [];
    const merged = new Map<string, DisplayAdjustment>();
    for (const l of lines) {
        if (l.adjType !== "RATE_CHANGE") {
            out.push({ ...l, shiftDateEnd: l.shiftDate });
            continue;
        }
        const k = [l.sourcePeriodStart, l.oldRate, l.rate, l.changedAt ? fmtInstantDay(l.changedAt) : ""].join("|");
        const m = merged.get(k);
        if (!m) {
            const row = { ...l, shiftDateEnd: l.shiftDate };
            merged.set(k, row);
            out.push(row);
        } else {
            m.hours = round2(m.hours + l.hours);
            m.wage = round2(m.wage + l.wage);
            m.amount = round2(m.amount + l.amount);
            if (l.shiftDate < m.shiftDate) m.shiftDate = l.shiftDate;
            if (l.shiftDate > m.shiftDateEnd) m.shiftDateEnd = l.shiftDate;
        }
    }
    return out.sort((a, b) => a.shiftDate.localeCompare(b.shiftDate));
}

// ─── Database ──────────────────────────────────────────────────────────────────

type PaymentWithLines = Awaited<ReturnType<typeof loadPayments>>[number];

async function loadPayments(workerIds: string[]) {
    return prisma.payrollPayment.findMany({
        where: { workerId: { in: workerIds } },
        include: { lines: true },
        orderBy: { periodStart: "asc" },
    });
}

// Rows written before the lock feature have no snapshot.
export const isLegacyPayment = (p: { currentWage: number | null }) => p.currentWage === null;

export interface WorkerLockState {
    payments: PaymentWithLines[];
    byKey: Map<string, PaymentWithLines>;
    latestLocked: Cycle | null;
    // The one open cycle prior-period adjustments are carried into: the cycle right after
    // the worker's most recently locked one. Null when nothing has been locked yet.
    target: Cycle | null;
}

export async function loadLockStates(workerIds: string[]): Promise<Map<string, WorkerLockState>> {
    const ids = [...new Set(workerIds)];
    const states = new Map<string, WorkerLockState>();
    for (const id of ids) states.set(id, { payments: [], byKey: new Map(), latestLocked: null, target: null });
    if (ids.length === 0) return states;
    for (const p of await loadPayments(ids)) {
        const s = states.get(p.workerId)!;
        s.payments.push(p);
        s.byKey.set(cycleKey({ start: p.periodStart, end: p.periodEnd }), p);
    }
    for (const s of states.values()) {
        const last = s.payments[s.payments.length - 1];
        if (last) {
            s.latestLocked = { start: last.periodStart, end: last.periodEnd };
            s.target = nextCycle(s.latestLocked);
        }
    }
    return states;
}

const ASSIGNMENT_INCLUDE = {
    job: { select: { startTimeStr: true, endTimeStr: true, bonus: true } },
    recap: { select: { id: true, status: true, reimbursement: true, submittedAt: true, approvedAt: true } },
    breaks: { select: { startTime: true, endTime: true } },
} as const;

/**
 * Live prior-period adjustments for each worker: every non-zero (owed now − paid so far)
 * across that worker's snapshotted locked cycles. These belong in the worker's `target`
 * cycle until it is locked, at which point they are frozen into it.
 */
export async function computePendingAdjustments(
    states: Map<string, WorkerLockState>
): Promise<Map<string, AdjustmentLine[]>> {
    const result = new Map<string, AdjustmentLine[]>();
    const workerIds: string[] = [];
    const paidIds = new Set<string>();
    let minStart = "9999-12-31", maxEnd = "0000-01-01";

    for (const [wid, s] of states) {
        result.set(wid, []);
        const snap = s.payments.filter((p) => !isLegacyPayment(p));
        if (snap.length === 0) continue;
        workerIds.push(wid);
        for (const p of snap) {
            p.lines.forEach((l) => paidIds.add(l.assignmentId));
            if (p.periodStart < minStart) minStart = p.periodStart;
            if (p.periodEnd > maxEnd) maxEnd = p.periodEnd;
        }
    }
    if (workerIds.length === 0) return result;

    const PAD_MS = 36 * 60 * 60 * 1000; // over-fetch date-less shifts; precise check below
    const [users, assignments, rateRows] = await Promise.all([
        prisma.user.findMany({
            where: { id: { in: workerIds } },
            select: { id: true, hourlyWage: true, market: { select: { timezone: true } } },
        }),
        prisma.jobAssignment.findMany({
            where: {
                OR: [
                    { id: { in: [...paidIds] } },
                    {
                        workerId: { in: workerIds },
                        OR: [
                            { date: { gte: new Date(`${minStart}T00:00:00.000Z`), lte: new Date(`${maxEnd}T00:00:00.000Z`) } },
                            {
                                date: null,
                                clockIn: {
                                    gte: new Date(new Date(`${minStart}T00:00:00.000Z`).getTime() - PAD_MS),
                                    lte: new Date(new Date(`${maxEnd}T23:59:59.999Z`).getTime() + PAD_MS),
                                },
                            },
                        ],
                    },
                ],
            },
            include: ASSIGNMENT_INCLUDE,
        }),
        prisma.payRateHistory.findMany({
            where: { workerId: { in: workerIds } },
            orderBy: { effectiveFrom: "asc" },
            select: { workerId: true, effectiveFrom: true, createdAt: true },
        }),
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const rates = await buildRateResolver(workerIds);
    const rateRowsByWorker = new Map<string, typeof rateRows>();
    for (const r of rateRows) {
        if (!rateRowsByWorker.has(r.workerId)) rateRowsByWorker.set(r.workerId, []);
        rateRowsByWorker.get(r.workerId)!.push(r);
    }

    // Fallback "date the change was made" for edits that leave no timestamp on the row
    // itself (clock-time edits, deletions): the latest audit entry for the shift or recap.
    const auditIds = [...paidIds, ...assignments.map((a) => a.recap?.id).filter(Boolean) as string[]];
    const audits = auditIds.length
        ? await prisma.auditLog.findMany({
              where: { entityId: { in: auditIds } },
              select: { entityId: true, createdAt: true },
          })
        : [];
    const recapToAssignment = new Map(assignments.filter((a) => a.recap).map((a) => [a.recap!.id, a.id]));
    const lastChangeAt = new Map<string, Date>();
    for (const a of audits) {
        const id = recapToAssignment.get(a.entityId) ?? a.entityId;
        const prev = lastChangeAt.get(id);
        if (!prev || a.createdAt > prev) lastChangeAt.set(id, a.createdAt);
    }

    for (const wid of workerIds) {
        const s = states.get(wid)!;
        const user = userById.get(wid);
        const tz = resolveStoreTimezone(null, user?.market);
        const snapPayments = s.payments.filter((p) => !isLegacyPayment(p));
        const lockedAt = new Map(snapPayments.map((p) => [
            cycleKey({ start: p.periodStart, end: p.periodEnd }),
            p.lockedAt ?? p.createdAt,
        ]));

        const current = new Map<string, CurrentShift>();
        for (const a of assignments) {
            if (a.workerId !== wid) continue;
            if (!a.date && !a.clockIn) continue;
            const day = shiftDayKey(a, a.createdAt, tz);
            if (!lockedAt.has(cycleKey(cycleForDay(day)))) continue;
            const marker = a.date ?? new Date(`${day}T00:00:00.000Z`);
            const rate = getWorkerRate(rates, wid, marker, user?.hourlyWage ?? 0);
            const rows = rateRowsByWorker.get(wid) || [];
            let rateRow: CurrentShift["rateRow"] = null;
            for (const r of rows) if (r.effectiveFrom.getTime() <= marker.getTime()) rateRow = r;
            current.set(a.id, {
                shiftDate: day,
                rawHours: rawWorkedHours(a as any),
                rate,
                bonus: round2(computeBonus(a as any)),
                reimbursement: round2(computeReimbursementAndBottles(a as any).reimbursement),
                createdAt: a.createdAt,
                recap: a.recap ? { status: a.recap.status, submittedAt: a.recap.submittedAt, approvedAt: a.recap.approvedAt } : null,
                rateRow,
            });
        }

        const paidLines: PaidLine[] = snapPayments.flatMap((p) => p.lines);
        result.set(wid, diffAdjustments({ paidLines, current, lockedAt, lastChangeAt }));
    }
    return result;
}

export type CycleLockStatus = "LOCKED" | "LEGACY_PAID" | "OPEN";

export interface CycleLockInfo {
    status: CycleLockStatus;
    payment: PaymentWithLines | null;
    // LOCKED: the adjustments frozen into this cycle. OPEN: live adjustments when this is
    // the worker's target cycle, else none.
    adjustments: AdjustmentLine[];
    isTarget: boolean;
}

/** Lock status + adjustments for each worker in one cycle. One batch per report. */
export async function getCycleLockInfo(workerIds: string[], cycle: Cycle): Promise<Map<string, CycleLockInfo>> {
    const states = await loadLockStates(workerIds);
    const key = cycleKey(cycle);
    const needPending = new Map<string, WorkerLockState>();
    for (const [wid, s] of states) {
        if (!s.byKey.has(key) && s.target && cycleKey(s.target) === key) needPending.set(wid, s);
    }
    const pending = needPending.size ? await computePendingAdjustments(needPending) : new Map<string, AdjustmentLine[]>();

    const out = new Map<string, CycleLockInfo>();
    for (const [wid, s] of states) {
        const p = s.byKey.get(key) ?? null;
        if (p) {
            out.set(wid, {
                status: isLegacyPayment(p) ? "LEGACY_PAID" : "LOCKED",
                payment: p,
                adjustments: p.lines.filter((l) => l.kind === "ADJUSTMENT").map(storedToAdjustment),
                isTarget: false,
            });
        } else {
            out.set(wid, {
                status: "OPEN",
                payment: null,
                adjustments: pending.get(wid) ?? [],
                isTarget: needPending.has(wid),
            });
        }
    }
    return out;
}

export function storedToAdjustment(l: PaymentWithLines["lines"][number]): AdjustmentLine {
    return {
        assignmentId: l.assignmentId,
        shiftDate: l.shiftDate,
        sourcePeriodStart: l.sourcePeriodStart,
        sourcePeriodEnd: l.sourcePeriodEnd,
        adjType: (l.adjType || "CORRECTION") as AdjType,
        hours: l.hours,
        rate: l.rate,
        oldRate: l.oldRate,
        wage: l.wage,
        bonus: l.bonus,
        reimbursement: l.reimbursement,
        amount: round2(l.wage + l.bonus + l.reimbursement),
        reason: l.reason || "",
        changedAt: l.changedAt,
    };
}

export interface CycleSummary {
    currentHours: number;
    currentWage: number;
    currentBonus: number;
    currentReimb: number;
    adjWage: number;
    adjReimb: number;
    adjHours: number;
    totalPay: number;
    taxablePay: number;
}

export function summarize(current: ShiftPay[], adjustments: AdjustmentLine[]): CycleSummary {
    let currentHours = 0, currentWage = 0, currentBonus = 0, currentReimb = 0;
    for (const s of current) {
        currentHours += s.hours;
        currentWage += s.wage;
        currentBonus += s.bonus;
        currentReimb += s.reimbursement;
    }
    const adj = sumAdjustments(adjustments);
    const taxablePay = currentWage + currentBonus + adj.wage;
    return {
        currentHours: round2(currentHours),
        currentWage: round2(currentWage),
        currentBonus: round2(currentBonus),
        currentReimb: round2(currentReimb),
        adjWage: adj.wage,
        adjReimb: adj.reimb,
        adjHours: adj.hours,
        totalPay: round2(taxablePay + currentReimb + adj.reimb),
        taxablePay: round2(taxablePay),
    };
}

/** Summary for a locked (snapshotted) payment, read from its stored columns. */
export function storedSummary(p: PaymentWithLines): CycleSummary {
    return {
        currentHours: p.hoursPaid,
        currentWage: p.currentWage ?? 0,
        currentBonus: p.currentBonus ?? 0,
        currentReimb: p.currentReimb ?? 0,
        adjWage: p.adjWage ?? 0,
        adjReimb: p.adjReimb ?? 0,
        adjHours: p.adjHours ?? 0,
        totalPay: p.amountPaid,
        taxablePay: p.taxablePay ?? p.amountPaid - (p.currentReimb ?? 0),
    };
}

/**
 * The current-cycle shifts of one or more workers for an OPEN cycle, priced exactly as the
 * lock will freeze them. Same membership rule as every pay report (buildCycleAssignmentWhere
 * + the precise per-market check for date-less shifts).
 */
export async function priceOpenCycle(workerIds: string[], cycle: Cycle): Promise<Map<string, ShiftPay[]>> {
    const out = new Map<string, ShiftPay[]>(workerIds.map((id) => [id, []]));
    if (workerIds.length === 0) return out;
    const PAD_MS = 36 * 60 * 60 * 1000;
    const startMarker = new Date(`${cycle.start}T00:00:00.000Z`);
    const endMarker = new Date(`${cycle.end}T00:00:00.000Z`);
    const [users, assignments] = await Promise.all([
        prisma.user.findMany({
            where: { id: { in: workerIds } },
            select: { id: true, hourlyWage: true, market: { select: { timezone: true } } },
        }),
        prisma.jobAssignment.findMany({
            where: {
                workerId: { in: workerIds },
                OR: [
                    { date: { gte: startMarker, lte: endMarker } },
                    {
                        date: null,
                        clockIn: {
                            gte: new Date(startMarker.getTime() - PAD_MS),
                            lte: new Date(new Date(`${cycle.end}T23:59:59.999Z`).getTime() + PAD_MS),
                        },
                    },
                ],
            },
            include: ASSIGNMENT_INCLUDE,
        }),
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const rates = await buildRateResolver(workerIds);
    const key = cycleKey(cycle);
    for (const a of assignments) {
        const user = userById.get(a.workerId);
        const tz = resolveStoreTimezone(null, user?.market);
        if (!a.date && !a.clockIn) continue;
        const day = shiftDayKey(a, a.createdAt, tz);
        if (cycleKey(cycleForDay(day)) !== key) continue;
        const marker = a.date ?? new Date(`${day}T00:00:00.000Z`);
        const rate = getWorkerRate(rates, a.workerId, marker, user?.hourlyWage ?? 0);
        out.get(a.workerId)!.push(priceShift(a as any, day, rate));
    }
    return out;
}

// ─── Notices at the point of change ────────────────────────────────────────────
//
// Edits to an already-paid cycle are allowed; they just don't land in that cycle. These
// return a one-line heads-up for the admin UI to show (or null). They never throw — a
// notice must never block the change it's describing.

async function nextOpenLabel(workerId: string): Promise<string> {
    const last = await prisma.payrollPayment.findFirst({
        where: { workerId },
        orderBy: { periodStart: "desc" },
        select: { periodStart: true, periodEnd: true },
    });
    return last ? cycleLabel(nextCycle({ start: last.periodStart, end: last.periodEnd })) : "the next";
}

/** A change to one shift (by its date marker) of a worker whose cycle may be locked. */
export async function payrollNoticeForShift(
    workerId: string | null | undefined,
    date: Date | string | null | undefined
): Promise<string | null> {
    try {
        if (!workerId || !date) return null;
        const c = cycleForDay(new Date(date).toISOString().slice(0, 10));
        const paid = await prisma.payrollPayment.findUnique({
            where: { workerId_periodStart_periodEnd: { workerId, periodStart: c.start, periodEnd: c.end } },
            select: { id: true },
        });
        if (!paid) return null;
        return `The ${cycleLabel(c)} pay cycle is already paid for this worker, so that report won't change. ` +
            `Any difference in pay will be added as a prior-period adjustment in the ${await nextOpenLabel(workerId)} pay report.`;
    } catch {
        return null;
    }
}

/** A pay-rate change effective from `effectiveFrom` (UTC-midnight marker). */
export async function payrollNoticeForRate(workerId: string, effectiveFrom: Date | null | undefined): Promise<string | null> {
    try {
        if (!effectiveFrom) return null;
        const day = new Date(effectiveFrom).toISOString().slice(0, 10);
        const paid = await prisma.payrollPayment.findMany({
            where: { workerId, periodEnd: { gte: day } },
            orderBy: { periodStart: "asc" },
            select: { periodStart: true, periodEnd: true },
        });
        if (paid.length === 0) return null;
        const labels = paid.map((p) => cycleLabel({ start: p.periodStart, end: p.periodEnd }));
        return `This rate is effective inside ${labels.length === 1 ? "an already-paid cycle" : "already-paid cycles"} (${labels.join(", ")}). ` +
            `Those reports won't change; the pay difference will be added as a prior-period adjustment in the ${await nextOpenLabel(workerId)} pay report.`;
    } catch {
        return null;
    }
}
