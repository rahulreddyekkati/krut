import { describe, it, expect } from "vitest";
import { upcomingRowsForJob } from "../byDateRows";

const TODAY = "2026-10-13";
const noAssigner = () => null;

const job = (assignments: any[], extra: any = {}) => ({
    id: "job1",
    storeId: "store1",
    startTimeStr: "17:00",
    endTimeStr: "20:00",
    date: new Date("2026-10-31T00:00:00.000Z"),
    status: "OPEN",
    store: { name: "Total Wine 510", market: { id: "m1", name: "Austin, TX" } },
    assignments,
    ...extra,
});

const asg = (id: string, date: string, extra: any = {}) => ({
    id,
    workerId: `w-${id}`,
    worker: { id: `w-${id}`, name: `Worker ${id}` },
    status: "ASSIGNED",
    requestedWorkerId: null,
    date: new Date(date),
    ...extra,
});

// Mirrors rowKey() in app/admin/jobs/page.tsx
const rowKey = (r: any) => r.assignmentId ?? `${r.jobId}-${r.date ?? "recurring"}`;

describe("upcomingRowsForJob", () => {
    it("shows a job with no assignments as Unassigned on its own date", () => {
        const rows = upcomingRowsForJob(job([]), TODAY, noAssigner);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            assignmentId: null,
            status: null,
            assignedWorker: "Unassigned",
            date: "2026-10-31T00:00:00.000Z",
            startTime: "17:00",
            endTime: "20:00",
        });
    });

    it("shows the worker assigned on the job's date", () => {
        const rows = upcomingRowsForJob(job([asg("a1", "2026-10-31T00:00:00.000Z")]), TODAY, noAssigner);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ assignmentId: "a1", assignedWorker: "Worker a1", date: "2026-10-31T00:00:00.000Z" });
        expect(rows[0]).not.toHaveProperty("offDate");
    });

    it("keeps a released (AVAILABLE) shift as its own row, with no extra Unassigned row", () => {
        const rows = upcomingRowsForJob(
            job([asg("a1", "2026-10-31T00:00:00.000Z", { status: "AVAILABLE" })]), TODAY, noAssigner
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ assignmentId: "a1", status: "AVAILABLE" });
    });

    it("shows the job's date as Unassigned when its only assignment is on a past day", () => {
        const rows = upcomingRowsForJob(
            job([asg("a1", "2026-10-08T00:00:00.000Z", { status: "RECAP_PENDING" })], { status: "RECAP_PENDING" }),
            TODAY, noAssigner
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ assignmentId: null, status: null, assignedWorker: "Unassigned", date: "2026-10-31T00:00:00.000Z" });
    });

    it("lists an upcoming different-day assignment under its own date, flagged, next to the Unassigned row", () => {
        const rows = upcomingRowsForJob(job([asg("a1", "2026-10-20T00:00:00.000Z")]), TODAY, noAssigner);
        expect(rows).toHaveLength(2);
        expect(rows[0]).toMatchObject({ assignmentId: null, date: "2026-10-31T00:00:00.000Z" });
        expect(rows[1]).toMatchObject({ assignmentId: "a1", date: "2026-10-20T00:00:00.000Z", offDate: true });
        expect(new Set(rows.map(rowKey)).size).toBe(2);
    });

    it("treats a different-day assignment dated today as still upcoming", () => {
        const rows = upcomingRowsForJob(job([asg("a1", `${TODAY}T00:00:00.000Z`)]), TODAY, noAssigner);
        expect(rows.map(r => r.assignmentId)).toEqual([null, "a1"]);
    });

    it("shows every worker assigned on the job's date", () => {
        const rows = upcomingRowsForJob(
            job([asg("a1", "2026-10-31T00:00:00.000Z"), asg("a2", "2026-10-31T00:00:00.000Z")]), TODAY, noAssigner
        );
        expect(rows.map(r => r.assignmentId)).toEqual(["a1", "a2"]);
    });

    it("matches a legacy non-midnight assignment date to the job's day", () => {
        const rows = upcomingRowsForJob(job([asg("a1", "2026-10-31T05:00:00.000Z")]), TODAY, noAssigner);
        expect(rows).toHaveLength(1);
        expect(rows[0].assignmentId).toBe("a1");
    });

    it("returns to Unassigned once the on-date assignment is removed", () => {
        const past = asg("old", "2026-10-08T00:00:00.000Z");
        const onDate = asg("a1", "2026-10-31T00:00:00.000Z");
        expect(upcomingRowsForJob(job([past, onDate]), TODAY, noAssigner).map(r => r.assignmentId)).toEqual(["a1"]);
        expect(upcomingRowsForJob(job([past]), TODAY, noAssigner).map(r => r.assignmentId)).toEqual([null]);
    });

    it("passes the assigner name through for assigned rows", () => {
        const rows = upcomingRowsForJob(job([asg("a1", "2026-10-31T00:00:00.000Z")]), TODAY, () => "Admin A");
        expect(rows[0].assignedByName).toBe("Admin A");
    });
});
