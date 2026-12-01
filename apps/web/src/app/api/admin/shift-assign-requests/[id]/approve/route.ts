import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireAuth } from "@/lib/auth";
import { handleApiError } from "@/lib/apiError";
import { sendPushToUser } from "@/lib/notifications";
import { sendShiftAssignedEmail } from "@/lib/mailer";
import { assignerId } from "@/lib/assignedBy";
import { jobBrandDefault } from "@/lib/brand";

export async function POST(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const user = await requireAuth(request, ["ADMIN", "MARKET_MANAGER"]);
        const { id: requestId } = await context.params;

        const shiftRequest = await prisma.shiftRequest.findUnique({
            where: { id: requestId },
            include: {
                job: { include: { store: true } },
                worker: { select: { email: true } }
            }
        });

        if (!shiftRequest || shiftRequest.status !== "PENDING") {
            return NextResponse.json({ error: "Request not found or no longer pending" }, { status: 404 });
        }

        const dateLabel = shiftRequest.date
            ? new Date(shiftRequest.date).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" })
            : "Unknown date";

        const pushQueue: Array<{ userId: string; title: string; message: string }> = [];
        const assignedById = assignerId(user);

        await prisma.$transaction(async (tx) => {
            if (shiftRequest.assignmentId) {
                // New flow: transfer the AVAILABLE assignment to the requesting worker
                const assignment = await tx.jobAssignment.findUnique({
                    where: { id: shiftRequest.assignmentId }
                });

                if (!assignment || assignment.status !== "AVAILABLE") {
                    throw new Error("Assignment is no longer available");
                }

                // Transfer ownership
                await tx.jobAssignment.update({
                    where: { id: shiftRequest.assignmentId },
                    data: {
                        workerId: shiftRequest.workerId,
                        status: "ASSIGNED",
                        releasedByWorkerId: null,
                        requestedWorkerId: null, // invite (if any) consumed
                        assignedById
                    }
                });
                await tx.auditLog.create({
                    data: {
                        actorId: user.id,
                        action: "SHIFT_REASSIGNED",
                        entityType: "JobAssignment",
                        entityId: assignment.id,
                        oldValue: JSON.stringify({ workerId: assignment.workerId, assignedById: assignment.assignedById, status: assignment.status }),
                        newValue: JSON.stringify({ workerId: shiftRequest.workerId, assignedById, status: "ASSIGNED" }),
                    }
                });

                // Deny all other pending requests for this assignment
                const otherRequests = await tx.shiftRequest.findMany({
                    where: {
                        assignmentId: shiftRequest.assignmentId,
                        id: { not: requestId },
                        status: "PENDING"
                    }
                });

                for (const other of otherRequests) {
                    await tx.shiftRequest.update({ where: { id: other.id }, data: { status: "DENIED" } });
                    const noLongerAvailableMsg = `The shift at ${shiftRequest.job.store.name} on ${dateLabel} has been assigned to another worker.`;
                    await tx.notification.create({
                        data: { userId: other.workerId, title: "Shift No Longer Available", message: noLongerAvailableMsg }
                    });
                    pushQueue.push({ userId: other.workerId, title: "Shift No Longer Available", message: noLongerAvailableMsg });
                }
            } else {
                // Legacy flow: create a new assignment for an OPEN job
                if (shiftRequest.job.status !== "OPEN") {
                    await tx.shiftRequest.update({ where: { id: requestId }, data: { status: "DENIED" } });
                    throw new Error("Job is already assigned to someone else");
                }

                await tx.jobAssignment.create({
                    data: {
                        jobId: shiftRequest.jobId,
                        workerId: shiftRequest.workerId,
                        date: shiftRequest.date,
                        assignedById,
                        brandAllocation: await jobBrandDefault(tx, shiftRequest.jobId)
                    }
                });
                await tx.job.update({ where: { id: shiftRequest.jobId }, data: { status: "ASSIGNED" } });

                // Deny other pending requests for this job
                const otherRequests = await tx.shiftRequest.findMany({
                    where: { jobId: shiftRequest.jobId, id: { not: requestId }, status: "PENDING" }
                });
                for (const other of otherRequests) {
                    await tx.shiftRequest.update({ where: { id: other.id }, data: { status: "DENIED" } });
                    const noLongerAvailableMsg = `The shift at ${shiftRequest.job.store.name} on ${dateLabel} has been assigned to another worker.`;
                    await tx.notification.create({
                        data: { userId: other.workerId, title: "Shift No Longer Available", message: noLongerAvailableMsg }
                    });
                    pushQueue.push({ userId: other.workerId, title: "Shift No Longer Available", message: noLongerAvailableMsg });
                }
            }

            // Approve this request and notify the worker
            await tx.shiftRequest.update({ where: { id: requestId }, data: { status: "APPROVED" } });
            const assignedMsg = `Your request for the shift at ${shiftRequest.job.store.name} on ${dateLabel} has been approved.`;
            await tx.notification.create({
                data: { userId: shiftRequest.workerId, title: "Shift Assigned", message: assignedMsg }
            });
            pushQueue.push({ userId: shiftRequest.workerId, title: "Shift Assigned", message: assignedMsg });
        });

        for (const n of pushQueue) {
            sendPushToUser(n.userId, n.title, n.message).catch(() => {});
        }

        if (shiftRequest.worker?.email) {
            sendShiftAssignedEmail(
                shiftRequest.worker.email,
                shiftRequest.job.store.name,
                dateLabel,
                shiftRequest.job.startTimeStr,
                shiftRequest.job.endTimeStr
            ).catch(() => {});
        }

        return NextResponse.json({ success: true });
    } catch (error) {
        return handleApiError(error);
    }
}
