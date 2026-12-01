import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ default: {} }));

import {
    computeAssignedHours,
    rawWorkedHours,
    computeWorkedHours,
    hasWithheldHours,
    computeBonus,
    computeReimbursementAndBottles,
    accumulatePayrollTotals,
    computePayFigures,
    computePayFiguresFromWage,
    buildCycleAssignmentWhere,
    buildDateMarkerRange,
    shiftDayKey,
    assignmentBelongsToCyclePreciseCheck,
    sumReleaseHoursToSubtract,
    type PayrollAssignmentLike,
} from "@/lib/payroll";
import { resolveRateForDate, getWorkerRate } from "@/lib/payRate";
import { summarize, sumAdjustments } from "@/lib/payrollLock";

function shift(overrides: Partial<PayrollAssignmentLike> = {}): PayrollAssignmentLike {
    return {
        date: "2026-10-05T00:00:00.000Z",
        clockIn: "2026-10-05T19:00:00.000Z", // 2 PM Central
        clockOut: "2026-10-05T23:00:00.000Z", // 6 PM Central
        breakTimeMinutes: 0,
        workedHours: null,
        bonus: null,
        customStartTimeStr: null,
        customEndTimeStr: null,
        job: { startTimeStr: "14:00", endTimeStr: "18:00", bonus: null },
        recap: { status: "APPROVED", reimbursement: 12.5, skus: [{ bottlesSold: 3 }, { bottlesSold: null }] },
        ...overrides,
    };
}

describe("hours", () => {
    it("assigned hours use the per-worker custom times when set", () => {
        expect(computeAssignedHours(shift())).toBe(4);
        expect(computeAssignedHours(shift({ customStartTimeStr: "15:00" }))).toBe(3);
        expect(computeAssignedHours(shift({ customEndTimeStr: "20:30" }))).toBe(6.5);
    });

    it("an overnight shift 10 PM–2 AM is 4 hours, not -20", () => {
        expect(computeAssignedHours(shift({ job: { startTimeStr: "22:00", endTimeStr: "02:00", bonus: null } }))).toBe(4);
    });

    it("a shift with no times on file counts 0 assigned hours instead of crashing", () => {
        expect(computeAssignedHours(shift({ job: { startTimeStr: null, endTimeStr: null, bonus: null } }))).toBe(0);
    });

    it("trusts the stored workedHours, else computes clock-out − clock-in − break", () => {
        expect(rawWorkedHours(shift({ workedHours: 3.25 }))).toBe(3.25);
        expect(rawWorkedHours(shift({ breakTimeMinutes: 30 }))).toBe(3.5);
        expect(rawWorkedHours(shift({ workedHours: 0 }))).toBe(0); // explicit 0 is respected
    });

    it("never goes negative: a break longer than the shift, or clock-out before clock-in", () => {
        expect(rawWorkedHours(shift({ breakTimeMinutes: 600 }))).toBe(0);
        expect(rawWorkedHours(shift({ clockOut: "2026-10-05T18:00:00.000Z" }))).toBe(0);
    });

    it("a no-show (never clocked in) or still-clocked-in shift has 0 worked hours", () => {
        expect(rawWorkedHours(shift({ clockIn: null, clockOut: null }))).toBe(0);
        expect(rawWorkedHours(shift({ clockOut: null }))).toBe(0);
    });

    it("withholds hours for a missing or rejected recap only when asked to", () => {
        const noRecap = shift({ recap: null });
        expect(computeWorkedHours(noRecap, { withholdIncomplete: true })).toBe(0);
        expect(computeWorkedHours(noRecap, { withholdIncomplete: false })).toBe(4);
        expect(computeWorkedHours(shift({ recap: { status: "REJECTED", reimbursement: 0 } }), { withholdIncomplete: true })).toBe(0);
        // A recap still waiting for review does NOT hold back hours.
        expect(computeWorkedHours(shift({ recap: { status: "PENDING", reimbursement: 0 } }), { withholdIncomplete: true })).toBe(4);
    });

    it("only flags 'recap needed' when real hours are being held back", () => {
        expect(hasWithheldHours(shift({ recap: null }), { withholdIncomplete: true })).toBe(true);
        expect(hasWithheldHours(shift({ recap: null, clockIn: null, clockOut: null }), { withholdIncomplete: true })).toBe(false);
    });
});

describe("bonus and reimbursement", () => {
    it("the per-shift bonus overrides the job bonus — including an explicit $0", () => {
        expect(computeBonus(shift({ job: { startTimeStr: "14:00", endTimeStr: "18:00", bonus: 50 } }))).toBe(50);
        expect(computeBonus(shift({ bonus: 25, job: { startTimeStr: "14:00", endTimeStr: "18:00", bonus: 50 } }))).toBe(25);
        expect(computeBonus(shift({ bonus: 0, job: { startTimeStr: "14:00", endTimeStr: "18:00", bonus: 50 } }))).toBe(0);
    });

    it("no-shows don't earn the bonus", () => {
        expect(computeBonus(shift({ clockIn: null, bonus: 25 }))).toBe(0);
    });

    it("reimbursement and bottles count only after the recap is approved", () => {
        expect(computeReimbursementAndBottles(shift())).toEqual({ reimbursement: 12.5, bottlesSold: 3 });
        expect(computeReimbursementAndBottles(shift({ recap: { status: "PENDING", reimbursement: 12.5 } }))).toEqual({ reimbursement: 0, bottlesSold: 0 });
        expect(computeReimbursementAndBottles(shift({ recap: null }))).toEqual({ reimbursement: 0, bottlesSold: 0 });
    });
});

describe("totals and pay", () => {
    it("prices each shift at its own rate", () => {
        const a = shift({ date: "2026-10-05T00:00:00.000Z" });
        const b = shift({ date: "2026-10-12T00:00:00.000Z" });
        const totals = accumulatePayrollTotals([a, b], (s) => (s === a ? 20 : 25), { withholdIncomplete: true });
        expect(totals.totalWorkedHours).toBe(8);
        expect(totals.totalWage).toBe(4 * 20 + 4 * 25);
        expect(totals.totalReimbursements).toBe(25);
    });

    it("taxable pay excludes reimbursement", () => {
        expect(computePayFigures(20, { totalWorkedHours: 10, totalReimbursements: 30, totalBonus: 15 }))
            .toEqual({ payForCycle: 245, taxablePay: 215 });
        expect(computePayFiguresFromWage({ totalWage: 200, totalReimbursements: 30, totalBonus: 15 }))
            .toEqual({ payForCycle: 245, taxablePay: 215 });
    });

    it("an empty cycle pays $0, not NaN", () => {
        const t = accumulatePayrollTotals([], () => 20);
        expect(computePayFiguresFromWage(t)).toEqual({ payForCycle: 0, taxablePay: 0 });
    });

    it("money is rounded to the cent (no $0.30000000000000004)", () => {
        const s = summarize(
            [{ assignmentId: "a", shiftDate: "2026-10-05", hours: 0.1, rate: 1, wage: 0.1, bonus: 0.2, reimbursement: 0 }],
            []
        );
        expect(s.totalPay).toBe(0.3);
    });

    it("rate-change adjustment lines don't add to paid hours", () => {
        expect(sumAdjustments([
            { adjType: "RATE_CHANGE", hours: 10, wage: 50, bonus: 0, reimbursement: 0 },
            { adjType: "LATE_RECAP", hours: 4, wage: 80, bonus: 0, reimbursement: 0 },
        ])).toEqual({ wage: 130, reimb: 0, hours: 4 });
    });
});

describe("which cycle a shift belongs to", () => {
    it("dated shifts are matched by their date only; undated ones by clock-in time", () => {
        const range = buildDateMarkerRange("2026-10-01", "2026-10-15");
        const where = buildCycleAssignmentWhere(range, new Date(0), new Date(1));
        expect(where.OR[0]).toEqual({ date: { gte: new Date("2026-10-01T00:00:00.000Z"), lte: new Date("2026-10-15T00:00:00.000Z") } });
        expect(where.OR[1]).toMatchObject({ date: null });
    });

    it("an overnight shift that starts on the 15th stays in the 1st–15th", () => {
        expect(shiftDayKey({ date: "2026-10-15T00:00:00.000Z", clockIn: "2026-10-16T05:30:00.000Z" }, new Date(), "America/Chicago"))
            .toBe("2026-10-15");
    });

    it("an undated 8 PM Central clock-in counts on that Central day, not the next UTC day", () => {
        expect(shiftDayKey({ date: null, clockIn: "2026-10-16T01:00:00.000Z" }, new Date(), "America/Chicago")).toBe("2026-10-15");
    });

    it("the precise check keeps dated shifts and filters undated ones by the real window", () => {
        const s = new Date("2026-10-01T05:00:00Z"), e = new Date("2026-10-16T04:59:59Z");
        expect(assignmentBelongsToCyclePreciseCheck({ date: "2026-10-03T00:00:00Z", clockIn: null }, s, e)).toBe(true);
        expect(assignmentBelongsToCyclePreciseCheck({ date: null, clockIn: "2026-10-16T05:30:00Z" }, s, e)).toBe(false);
        expect(assignmentBelongsToCyclePreciseCheck({ date: null, clockIn: null }, s, e)).toBe(false);
    });

    it("released shifts subtract hours only while the releaser still owns them", () => {
        const rel = (assignmentId: string) => ({ workerId: "w1", assignmentId, jobId: "j", date: null, job: { startTimeStr: "14:00", endTimeStr: "18:00" } });
        expect(sumReleaseHoursToSubtract([rel("a1"), rel("a2")], (r) => r.assignmentId === "a1")).toBe(4);
    });
});

describe("effective-dated pay rates", () => {
    const history = [
        { hourlyWage: 18, effectiveFrom: new Date("2026-01-01T00:00:00Z") },
        { hourlyWage: 20, effectiveFrom: new Date("2026-09-16T00:00:00Z") },
        { hourlyWage: 22, effectiveFrom: new Date("2026-11-01T00:00:00Z") },
    ];

    it("uses the rate in effect on the shift's own date", () => {
        expect(resolveRateForDate(history, "2026-09-15T00:00:00Z", 22)).toBe(18);
        expect(resolveRateForDate(history, "2026-09-16T00:00:00Z", 22)).toBe(20); // effective that day
        expect(resolveRateForDate(history, new Date("2026-10-31T00:00:00Z"), 22)).toBe(20); // raise not yet effective
        expect(resolveRateForDate(history, "2026-11-01T00:00:00Z", 22)).toBe(22);
    });

    it("falls back to the earliest row for older shifts, and to the current wage with no history", () => {
        expect(resolveRateForDate(history, "2025-06-01T00:00:00Z", 22)).toBe(18);
        expect(resolveRateForDate([], "2026-10-01T00:00:00Z", 19)).toBe(19);
        expect(resolveRateForDate(undefined, "2026-10-01T00:00:00Z", null)).toBe(0);
        expect(getWorkerRate(new Map(), "nobody", "2026-10-01", 15)).toBe(15);
    });
});
