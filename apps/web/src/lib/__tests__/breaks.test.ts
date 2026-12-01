import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ default: {} }));

import {
    BREAK_ALLOWANCE_MINUTES,
    computeBreakDeduction,
    computeShiftWorkedHours,
    shiftDeductionSeconds,
    breakCacheMinutes,
    type BreakSpan,
} from "@/lib/breaks";
import { rawWorkedHours, type PayrollAssignmentLike } from "@/lib/payroll";

// Shift: 2:00–6:00 PM Central on Oct 10 2026 (UTC-5).
const t = (hhmmss: string) => new Date(`2026-10-10T${hhmmss.length === 5 ? hhmmss + ":00" : hhmmss}-05:00`);
const IN = t("14:00");
const OUT = t("18:00");
const brk = (start: string, end: string | null): BreakSpan => ({ startTime: t(start), endTime: end ? t(end) : null });
const deduct = (breaks: BreakSpan[], clockOut = OUT) => computeBreakDeduction(breaks, IN, clockOut);

describe("computeBreakDeduction — the 15-minute per-shift allowance", () => {
    it("the allowance is a named 15-minute constant", () => {
        expect(BREAK_ALLOWANCE_MINUTES).toBe(15);
    });

    // The spec table.
    it.each([
        ["no breaks", [], 0, 0],
        ["one 10 min", [brk("15:00", "15:10")], 10 * 60, 0],
        ["one 15 min", [brk("15:00", "15:15")], 15 * 60, 0],
        ["one 25 min", [brk("15:00", "15:25")], 25 * 60, 10 * 60],
        ["10 min + 12 min", [brk("15:00", "15:10"), brk("16:00", "16:12")], 22 * 60, 7 * 60],
        ["three of 40 s", [brk("15:00:00", "15:00:40"), brk("15:10:00", "15:10:40"), brk("15:20:00", "15:20:40")], 120, 0],
        ["12 min 30 s + 10 min", [brk("15:00:00", "15:12:30"), brk("16:00", "16:10")], 22 * 60 + 30, 7 * 60 + 30],
    ])("%s → total %is, deducted %is", (_label, breaks, total, deducted) => {
        expect(deduct(breaks as BreakSpan[])).toEqual({ totalBreakSeconds: total, deductedSeconds: deducted });
    });

    it("a break that starts after the (capped) clock-out counts 0 — never negative, never added pay", () => {
        expect(deduct([brk("18:05", "18:40")])).toEqual({ totalBreakSeconds: 0, deductedSeconds: 0 });
        expect(deduct([brk("18:05", null)])).toEqual({ totalBreakSeconds: 0, deductedSeconds: 0 });
        expect(deduct([brk("18:00", null)])).toEqual({ totalBreakSeconds: 0, deductedSeconds: 0 }); // at clock-out exactly
        expect(computeShiftWorkedHours({ clockIn: IN, clockOut: OUT, breaks: [brk("18:05", null)] })).toBe(4);
    });

    it("an open break ends at clock-out", () => {
        expect(deduct([brk("17:30", null)])).toEqual({ totalBreakSeconds: 30 * 60, deductedSeconds: 15 * 60 });
    });

    it("a break that runs past clock-out is cut at clock-out; one from before clock-in is cut at clock-in", () => {
        expect(deduct([brk("17:40", "18:30")]).totalBreakSeconds).toBe(20 * 60);
        expect(deduct([brk("13:30", "14:20")]).totalBreakSeconds).toBe(20 * 60);
    });

    it("two open breaks at clock-out are both counted — overlapping time only once", () => {
        // Two "left the store" events that raced: both open since ~3 PM. The worker was away
        // one hour, so 60 min of break (45 deducted), not 120.
        expect(deduct([brk("15:00:00", null), brk("15:00:01", null)], t("16:00")))
            .toEqual({ totalBreakSeconds: 3600, deductedSeconds: 45 * 60 });
        // Separate open-then-closed spans still add up.
        expect(deduct([brk("15:00", "15:20"), brk("17:50", null)]).totalBreakSeconds).toBe(30 * 60);
    });

    it("a nonsense shift (clock-out not after clock-in) deducts nothing", () => {
        expect(computeBreakDeduction([brk("15:00", "15:30")], OUT, IN)).toEqual({ totalBreakSeconds: 0, deductedSeconds: 0 });
    });
});

describe("worked hours", () => {
    it("is clock-out − clock-in − deduction, rounded only at the end", () => {
        // 4 h − 7.5 min = 3.875 h → 3.88 (no per-break truncation of the 30 s)
        expect(computeShiftWorkedHours({ clockIn: IN, clockOut: OUT, breaks: [brk("15:00:00", "15:12:30"), brk("16:00", "16:10")] })).toBe(3.88);
        expect(computeShiftWorkedHours({ clockIn: IN, clockOut: OUT, breaks: [] })).toBe(4);
        expect(computeShiftWorkedHours({ clockIn: IN, clockOut: OUT, breaks: [brk("15:00", "15:25")] })).toBe(3.83);
    });

    it("never goes below 0", () => {
        expect(computeShiftWorkedHours({ clockIn: IN, clockOut: t("14:10"), breakOverrideMinutes: 60 })).toBe(0);
    });

    it("an admin override replaces the computed deduction and is final — no allowance on top", () => {
        const breaks = [brk("15:00", "16:00")]; // 60 min recorded → 45 deducted by the rule
        expect(shiftDeductionSeconds({ clockIn: IN, clockOut: OUT, breaks })).toBe(45 * 60);
        expect(shiftDeductionSeconds({ clockIn: IN, clockOut: OUT, breaks, breakOverrideMinutes: 20 })).toBe(20 * 60);
        expect(computeShiftWorkedHours({ clockIn: IN, clockOut: OUT, breaks, breakOverrideMinutes: 20 })).toBe(3.67);
        // An override of 10 (under the allowance) still deducts 10.
        expect(computeShiftWorkedHours({ clockIn: IN, clockOut: OUT, breaks: [], breakOverrideMinutes: 10 })).toBe(3.83);
        // Override 0 = admin says no deduction at all, even with recorded breaks.
        expect(computeShiftWorkedHours({ clockIn: IN, clockOut: OUT, breaks, breakOverrideMinutes: 0 })).toBe(4);
    });

    it("the display cache is whole deducted minutes", () => {
        expect(breakCacheMinutes(7 * 60 + 30)).toBe(8);
        expect(breakCacheMinutes(0)).toBe(0);
    });
});

describe("payroll fallback (rows without stored workedHours) uses the same rule", () => {
    const row = (overrides: Partial<PayrollAssignmentLike>): PayrollAssignmentLike => ({
        date: "2026-10-10T00:00:00.000Z", clockIn: IN, clockOut: OUT, breakTimeMinutes: 0, workedHours: null, bonus: null,
        customStartTimeStr: null, customEndTimeStr: null, job: { startTimeStr: "14:00", endTimeStr: "18:00", bonus: null }, recap: null,
        ...overrides,
    });

    it("stored hours still win (already-reported shifts don't move)", () => {
        expect(rawWorkedHours(row({ workedHours: 3.5, breaks: [brk("15:00", "15:25")] }))).toBe(3.5);
    });

    it("with break records → the allowance rule", () => {
        expect(rawWorkedHours(row({ breaks: [brk("15:00", "15:25")] }))).toBe(3.83);
    });

    it("with an override → the override", () => {
        expect(rawWorkedHours(row({ breaks: [], breakOverrideMinutes: 30 }))).toBe(3.5);
    });

    it("legacy rows (no break records, no override) keep their old stored break minutes", () => {
        expect(rawWorkedHours(row({ breaks: [], breakTimeMinutes: 30 }))).toBe(3.5);
    });
});
