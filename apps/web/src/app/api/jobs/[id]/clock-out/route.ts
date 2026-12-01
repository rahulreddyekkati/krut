import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { closeOpenBreaks, finalizeShiftHours } from "@/lib/breaks";

export async function POST(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const session = await getSession();
        if (!session || session.user.role !== "WORKER") {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const { id: jobId } = await context.params;
        const clockOutTime = new Date();

        const result = await prisma.$transaction(async (tx) => {
            // Atomic guard — updateMany with clockOut: null prevents double clock-out
            const updated = await tx.jobAssignment.updateMany({
                where: {
                    jobId,
                    workerId: session.user.id,
                    clockIn: { not: null },
                    clockOut: null,
                },
                data: { clockOut: clockOutTime, status: "RECAP_PENDING" }
            });

            if (updated.count === 0) {
                throw new Error("ALREADY_CLOCKED_OUT");
            }

            const assignment = await tx.jobAssignment.findFirst({
                where: { jobId, workerId: session.user.id, clockOut: clockOutTime }
            });

            if (!assignment || !assignment.clockIn) {
                throw new Error("ASSIGNMENT_NOT_FOUND");
            }

            // Close every open break on this shift at the clock-out, then apply the break rule.
            await closeOpenBreaks(tx, assignment.id, clockOutTime);
            const { workedHours, breakTimeMinutes } = await finalizeShiftHours(tx, {
                id: assignment.id,
                clockIn: assignment.clockIn,
                clockOut: clockOutTime,
                breakOverrideMinutes: assignment.breakOverrideMinutes,
            });

            await tx.jobAssignment.update({
                where: { id: assignment.id },
                data: { workedHours, breakTimeMinutes }
            });
            await tx.job.update({
                where: { id: jobId },
                data: { status: "RECAP_PENDING" }
            });

            return { clockOut: clockOutTime, workedHours, assignmentId: assignment.id };
        });

        return NextResponse.json({ success: true, ...result });
    } catch (error: any) {
        if (error.message === "ALREADY_CLOCKED_OUT") {
            return NextResponse.json({ error: "Already clocked out" }, { status: 400 });
        }
        return NextResponse.json({ error: "Internal server error" }, { status: 500 });
    }
}
