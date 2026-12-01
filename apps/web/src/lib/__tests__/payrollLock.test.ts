import { describe, it, expect, vi } from "vitest";

// payrollLock.ts imports the Prisma client at module load; the pure functions under test
// never touch it.
vi.mock("@/lib/prisma", () => ({ default: {} }));

import {
    cycleForDay,
    nextCycle,
    cycleHasEnded,
    cycleLabel,
    diffAdjustments,
    groupAdjustmentsForDisplay,
    summarize,
    cycleKey,
    type PaidLine,
    type CurrentShift,
} from "@/lib/payrollLock";

const SEP2 = { start: "2026-09-16", end: "2026-09-30" };
const OCT1 = { start: "2026-10-01", end: "2026-10-15" };
const LOCKED_SEP2 = new Date("2026-10-01T19:17:00Z"); // Oct 1, 2:17 PM Central
const LOCKED_OCT1 = new Date("2026-10-16T15:00:00Z");

function paid(id: string, day: string, hours: number, rate: number, extra: Partial<PaidLine> = {}): PaidLine {
    const c = cycleForDay(day);
    return {
        assignmentId: id, shiftDate: day, sourcePeriodStart: c.start, sourcePeriodEnd: c.end,
        kind: "CURRENT", adjType: null, hours, rate, wage: Math.round(hours * rate * 100) / 100,
        bonus: 0, reimbursement: 0, createdAt: LOCKED_SEP2, ...extra,
    };
}

function cur(day: string, rawHours: number, rate: number, extra: Partial<CurrentShift> = {}): CurrentShift {
    return {
        shiftDate: day, rawHours, rate, bonus: 0, reimbursement: 0, createdAt: new Date("2026-09-01T00:00:00Z"),
        recap: { status: "APPROVED", submittedAt: new Date("2026-09-20T00:00:00Z"), approvedAt: new Date("2026-09-21T00:00:00Z") },
        rateRow: null, ...extra,
    };
}

const locks = new Map([[cycleKey(SEP2), LOCKED_SEP2], [cycleKey(OCT1), LOCKED_OCT1]]);

describe("cycles", () => {
    it("maps a day to its semi-monthly cycle and steps forward", () => {
        expect(cycleForDay("2026-10-15")).toEqual(OCT1);
        expect(cycleForDay("2026-10-16")).toEqual({ start: "2026-10-16", end: "2026-10-31" });
        expect(cycleForDay("2026-02-20")).toEqual({ start: "2026-02-16", end: "2026-02-28" });
        expect(nextCycle(SEP2)).toEqual(OCT1);
        expect(nextCycle(OCT1)).toEqual({ start: "2026-10-16", end: "2026-10-31" });
        expect(nextCycle({ start: "2026-12-16", end: "2026-12-31" })).toEqual({ start: "2027-01-01", end: "2027-01-15" });
        expect(cycleLabel(SEP2)).toBe("Sep 16–30, 2026");
    });

    it("a cycle is over only once its last day has ended in company time", () => {
        // 8pm Central on Oct 15 is already Oct 16 in UTC — the 1st–15th is not over yet.
        expect(cycleHasEnded(OCT1, new Date("2026-10-16T01:00:00Z"))).toBe(false);
        expect(cycleHasEnded(OCT1, new Date("2026-10-16T06:00:00Z"))).toBe(true);
    });
});

describe("diffAdjustments", () => {
    it("user scenario: a shift on the 16th is not in the locked 1st–15th, so nothing carries", () => {
        const out = diffAdjustments({
            paidLines: [paid("a15", "2026-10-15", 6, 30, { createdAt: LOCKED_OCT1 })],
            current: new Map([["a15", cur("2026-10-15", 6, 30)]]),
            lockedAt: locks,
        });
        expect(out).toEqual([]);
    });

    it("spec example: retroactive rate change → $254.70 rate adjustment", () => {
        const rateRow = { effectiveFrom: new Date("2026-09-16T00:00:00Z"), createdAt: new Date("2026-10-01T20:00:00Z") };
        // 50.94 hrs over three shifts, paid at $30
        const shifts = [["s1", "2026-09-17", 20], ["s2", "2026-09-22", 20], ["s3", "2026-09-29", 10.94]] as const;
        const out = diffAdjustments({
            paidLines: shifts.map(([id, d, h]) => paid(id, d, h, 30)),
            current: new Map(shifts.map(([id, d, h]) => [id, cur(d, h, 35, { rateRow })])),
            lockedAt: locks,
        });
        expect(out.every((l) => l.adjType === "RATE_CHANGE")).toBe(true);
        const grouped = groupAdjustmentsForDisplay(out);
        expect(grouped).toHaveLength(1);
        expect(grouped[0].hours).toBeCloseTo(50.94);
        expect(grouped[0].amount).toBeCloseTo(254.7);
        expect(grouped[0].oldRate).toBe(30);
        expect(grouped[0].rate).toBe(35);
        expect(grouped[0].reason).toBe(
            "Pay rate changed from $30.00 to $35.00 (effective 9/16/2026) on 10/1/2026, after the Sep 16–30, 2026 cycle was paid."
        );
    });

    it("no recap at lock → 0 hrs paid; recap after lock → late recap for full hours, paid once", () => {
        const noRecapLine = paid("a", "2026-10-15", 0, 30, { createdAt: LOCKED_OCT1 });
        const submittedAt = new Date("2026-10-17T15:00:00Z");
        const now = cur("2026-10-15", 6, 30, { recap: { status: "PENDING", submittedAt, approvedAt: null } });
        const out = diffAdjustments({ paidLines: [noRecapLine], current: new Map([["a", now]]), lockedAt: locks });
        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({ adjType: "LATE_RECAP", hours: 6, wage: 180, amount: 180, changedAt: submittedAt });

        // Once that adjustment is frozen into the next locked cycle, nothing carries again.
        const frozen: PaidLine = { ...noRecapLine, kind: "ADJUSTMENT", adjType: "LATE_RECAP", hours: 6, wage: 180, createdAt: new Date() };
        expect(diffAdjustments({ paidLines: [noRecapLine, frozen], current: new Map([["a", now]]), lockedAt: locks })).toEqual([]);
    });

    it("still no recap after lock → nothing is owed yet (hours stay withheld)", () => {
        const out = diffAdjustments({
            paidLines: [paid("a", "2026-10-15", 0, 30, { createdAt: LOCKED_OCT1 })],
            current: new Map([["a", cur("2026-10-15", 6, 30, { recap: null })]]),
            lockedAt: locks,
        });
        expect(out).toEqual([]);
    });

    it("late approval → reimbursement-only line", () => {
        const approvedAt = new Date("2026-10-03T15:00:00Z");
        const out = diffAdjustments({
            paidLines: [paid("a", "2026-09-20", 8, 30)],
            current: new Map([["a", cur("2026-09-20", 8, 30, {
                reimbursement: 42.5,
                recap: { status: "APPROVED", submittedAt: new Date("2026-09-21T00:00:00Z"), approvedAt },
            })]]),
            lockedAt: locks,
        });
        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({ adjType: "LATE_APPROVAL", wage: 0, reimbursement: 42.5, amount: 42.5, changedAt: approvedAt });
    });

    it("shift added to a locked cycle after lock → manual shift with hours, pay and reimbursement", () => {
        const createdAt = new Date("2026-10-05T15:00:00Z");
        const out = diffAdjustments({
            paidLines: [],
            current: new Map([["m", cur("2026-09-25", 5, 30, { createdAt, reimbursement: 10, bonus: 20 })]]),
            lockedAt: locks,
        });
        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({ adjType: "MANUAL_SHIFT", hours: 5, wage: 150, bonus: 20, reimbursement: 10, amount: 180, changedAt: createdAt });
    });

    it("recap rejected after lock → negative correction", () => {
        const out = diffAdjustments({
            paidLines: [paid("a", "2026-09-20", 8, 30)],
            current: new Map([["a", cur("2026-09-20", 8, 30, { recap: { status: "REJECTED", submittedAt: null, approvedAt: null } })]]),
            lockedAt: locks,
        });
        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({ adjType: "CORRECTION", hours: -8, wage: -240, amount: -240 });
        expect(out[0].reason).toMatch(/^Recap rejected after the Sep 16–30, 2026 cycle was paid/);
    });

    it("shift deleted after lock → full deduction", () => {
        const out = diffAdjustments({
            paidLines: [paid("a", "2026-09-20", 8, 30, { reimbursement: 12 })],
            current: new Map(),
            lockedAt: locks,
        });
        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({ adjType: "CORRECTION", wage: -240, reimbursement: -12, amount: -252 });
    });

    it("rate change and hours edit together → re-price paid hours, then add new hours at new rate", () => {
        const out = diffAdjustments({
            paidLines: [paid("a", "2026-09-20", 8, 30)],
            current: new Map([["a", cur("2026-09-20", 10, 35)]]),
            lockedAt: locks,
        });
        const total = out.reduce((s, l) => s + l.amount, 0);
        expect(total).toBeCloseTo(10 * 35 - 8 * 30);
        expect(out.find((l) => l.adjType === "RATE_CHANGE")?.amount).toBeCloseTo(40);
        expect(out.find((l) => l.adjType === "CORRECTION")?.amount).toBeCloseTo(70);
    });

    it("a second change after the first adjustment was frozen carries only the new difference", () => {
        const first: PaidLine = { ...paid("a", "2026-09-20", 8, 35), kind: "ADJUSTMENT", adjType: "RATE_CHANGE", wage: 40, createdAt: LOCKED_OCT1 };
        const out = diffAdjustments({
            paidLines: [paid("a", "2026-09-20", 8, 30), first],
            current: new Map([["a", cur("2026-09-20", 8, 36)]]),
            lockedAt: locks,
        });
        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({ adjType: "RATE_CHANGE", oldRate: 35, rate: 36, amount: 8 });
    });
});

describe("summarize", () => {
    it("taxable pay = wages + bonus + wage adjustments; reimbursements excluded", () => {
        const s = summarize(
            [{ assignmentId: "x", shiftDate: "2026-10-02", hours: 10, rate: 30, wage: 300, bonus: 20, reimbursement: 15 }],
            [
                { assignmentId: "y", shiftDate: "2026-09-20", sourcePeriodStart: SEP2.start, sourcePeriodEnd: SEP2.end, adjType: "RATE_CHANGE", hours: 8, rate: 35, oldRate: 30, wage: 40, bonus: 0, reimbursement: 0, amount: 40, reason: "", changedAt: null },
                { assignmentId: "z", shiftDate: "2026-09-21", sourcePeriodStart: SEP2.start, sourcePeriodEnd: SEP2.end, adjType: "LATE_APPROVAL", hours: 0, rate: 35, oldRate: null, wage: 0, bonus: 0, reimbursement: 25, amount: 25, reason: "", changedAt: null },
            ]
        );
        expect(s).toMatchObject({ currentWage: 300, currentBonus: 20, currentReimb: 15, adjWage: 40, adjReimb: 25, adjHours: 0, taxablePay: 360, totalPay: 400 });
    });
});
