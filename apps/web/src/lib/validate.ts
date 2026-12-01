import { z } from "zod";
import { STORE_CHAINS } from "@/lib/storeChain";
import { validateTimezone } from "@/lib/timezone";

// ─── Auth ────────────────────────────────────────────────────────────────────

export const loginSchema = z.object({
    email: z.string().email("Invalid email address"),
    password: z.string().min(1, "Password is required"),
});

export const registerSchema = z.object({
    token: z.string().min(1, "Invite token is required"),
    email: z.string().email("Invalid email address"),
    password: z
        .string()
        .min(8, "Password must be at least 8 characters")
        .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
        .regex(/[0-9]/, "Password must contain at least one number"),
    name: z.string().trim().min(1, "Name is required").max(100),
    // Any common format ("(214) 555-0123", "+1 214 555 0123"); only the digit count is checked.
    phone: z
        .string()
        .trim()
        .max(30)
        .refine(v => { const n = v.replace(/\D/g, "").length; return n >= 10 && n <= 15; }, "Enter a valid phone number"),
});

export const forgotPasswordSchema = z.object({
    email: z.string().email("Invalid email address"),
});

export const verifyOtpSchema = z.object({
    email: z.string().email("Invalid email address"),
    otp: z.string().regex(/^\d{6}$/, "Code must be 6 digits"),
});

export const resetPasswordSchema = z.object({
    resetToken: z.string().min(1, "Reset token is required"),
    newPassword: z
        .string()
        .min(8, "Password must be at least 8 characters")
        .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
        .regex(/[0-9]/, "Password must contain at least one number"),
});

// ─── Invites ─────────────────────────────────────────────────────────────────

export const inviteSchema = z.object({
    email: z.string().email("Invalid email address"),
    role: z.enum(["ADMIN", "MARKET_MANAGER", "WORKER"]),
    marketId: z.string().optional(),
    hourlyWage: z.number().min(0, "Hourly wage must be non-negative").optional(),
});

// ─── Stores ──────────────────────────────────────────────────────────────────

export const storeSchema = z.object({
    name: z.string().min(1, "Store name is required").max(200),
    address: z.string().min(1, "Address is required"),
    latitude: z
        .number()
        .min(-90, "Latitude must be ≥ -90")
        .max(90, "Latitude must be ≤ 90"),
    longitude: z
        .number()
        .min(-180, "Longitude must be ≥ -180")
        .max(180, "Longitude must be ≤ 180"),
    marketId: z.string().min(1, "Market ID is required"),
    radius: z
        .number()
        .min(10, "Geofence radius must be at least 10 meters")
        .default(100),
    chain: z.enum(STORE_CHAINS).default("OTHER"),
    // Optional — the store creation form pre-fills this from the market's default
    // timezone, but a store can straddle a different zone than its market (e.g. El
    // Paso inside an otherwise-Central Texas market), so it's still overridable and
    // not required. When omitted, the API route falls back to the market's timezone.
    timezone: z
        .string()
        .refine(validateTimezone, "Invalid IANA timezone")
        .optional(),
});

// ─── Jobs ────────────────────────────────────────────────────────────────────

export const jobSchema = z.object({
    title: z.string().min(1, "Title is required").max(200),
    storeId: z.string().min(1, "Store ID is required"),
    startTime: z
        .string()
        .regex(/^\d{2}:\d{2}$/, "startTime must be HH:MM format"),
    endTime: z
        .string()
        .regex(/^\d{2}:\d{2}$/, "endTime must be HH:MM format"),
    // A calendar day, stored as a UTC-midnight marker. Any other string shape would be
    // parsed in the server's local zone and land off midnight.
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}/, "date must be YYYY-MM-DD").nullable().optional(),
    bonus: z.number().min(0).default(0),
    // Which brand the job is for; omitted or null = no brand.
    brand: z.enum(["KRUTO", "MULUK", "BOTH"]).nullable().optional(),
});

// ─── Clock In ────────────────────────────────────────────────────────────────

export const clockInSchema = z.object({
    latitude: z
        .number()
        .min(-90)
        .max(90),
    longitude: z
        .number()
        .min(-180)
        .max(180),
    timezone: z.string().optional(),
});

export const clockOutSchema = z.object({
    action: z.literal("CLOCK_OUT"),
    assignmentId: z.string().min(1),
    breakMinutes: z.number().int().min(0).default(0),
});

// ─── Recaps ──────────────────────────────────────────────────────────────────

const skuItemSchema = z.object({
    name: z.string().min(1),
    beginning: z
        .union([z.number(), z.string()])
        .transform(Number)
        .pipe(z.number().int().min(0, "Beginning inventory cannot be negative")),
    purchased: z
        .union([z.number(), z.string()])
        .transform(Number)
        .pipe(z.number().int().min(0, "Purchased cannot be negative")),
    sold: z
        .union([z.number(), z.string()])
        .transform(Number)
        .pipe(z.number().int().min(0, "Bottles sold cannot be negative")),
    storePrice: z
        .union([z.number(), z.string()])
        .transform(Number)
        .pipe(z.number().min(0, "Store price cannot be negative")),
}).superRefine((data, ctx) => {
    if (data.sold > data.beginning + data.purchased) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Bottles sold (${data.sold}) cannot exceed beginning inventory (${data.beginning}) + purchased (${data.purchased})`,
            path: ["sold"],
        });
    }
});

const MAX_BASE64_BYTES = 3 * 1024 * 1024; // 3MB per image — keep in sync with the mobile client's per-photo cap
const MAX_TOTAL_RECEIPT_BASE64_BYTES = 3 * 1024 * 1024; // 3MB combined — keep in sync with mobile client's combined cap

function getBase64ByteSize(dataUri: string): number {
    const base64Data = dataUri.split(",").pop() || dataUri;
    return Math.ceil((base64Data.length * 3) / 4);
}

export const sampleRequestSchema = z
    .object({
        jobAssignmentId: z.string().min(1, "jobAssignmentId is required"),
        inventoryItemIds: z.array(z.string().min(1)).default([]),
        notes: z.string().trim().max(500, "Notes must be 500 characters or fewer").optional(),
    })
    .refine((data) => data.inventoryItemIds.length > 0 || !!data.notes, {
        message: "Select at least one item or add a note",
        path: ["inventoryItemIds"],
    });

export const recapSchema = z.object({
    jobId: z.string().min(1, "jobId is required"),
    assignmentId: z.string().optional(),
    rushLevel: z.string().optional(),
    customersSampled: z
        .union([z.number(), z.string()])
        .transform(Number)
        .pipe(z.number().int().min(0)),
    receiptTotal: z
        .union([z.number(), z.string()])
        .transform(Number)
        .pipe(z.number().min(0)),
    reimbursementTotal: z
        .union([z.number(), z.string()])
        .transform(Number)
        .pipe(z.number().min(0)),
    customerFeedback: z.string().max(2000).optional(),
    receiptUrl: z
        .string()
        .optional()
        .refine(
            (val) => {
                if (!val) return true;

                // receiptUrl is a JSON-stringified array of data-URI images; fall back to
                // treating it as a single legacy data-URI string for backward compatibility.
                let images: string[];
                try {
                    const parsed = JSON.parse(val);
                    images = Array.isArray(parsed) && parsed.every((v) => typeof v === "string")
                        ? parsed
                        : [val];
                } catch {
                    images = [val];
                }

                if (images.length === 0) return true;

                const sizes = images.map(getBase64ByteSize);
                if (sizes.some((s) => s > MAX_BASE64_BYTES)) return false;

                const total = sizes.reduce((sum, s) => sum + s, 0);
                return total <= MAX_TOTAL_RECEIPT_BASE64_BYTES;
            },
            { message: "One or more receipt photos are too large" }
        ),
    inventoryData: z.record(z.string(), z.any()).optional(),
    // Store manager sign-off captured on the mobile recap form. Both are null/empty when the
    // worker ticks "manager unavailable". The signature is a base64 data-URI of the drawing.
    storeManagerName: z.string().trim().max(200).nullish(),
    managerSignature: z.string().max(1024 * 1024, "Signature image is too large").nullish(),
});

// Admin manually entering a recap on a worker's behalf (e.g. transcribing a paper
// recap for a shift stuck in RECAP_PENDING with no submission). Same shape as
// recapSchema's worker-facing fields, minus jobId (derived from the assignment),
// plus optional clock-time/break corrections since these shifts often also need
// their clockIn/clockOut fixed up.
export const manualRecapSchema = z.object({
    clockIn: z.string().datetime().optional(),
    clockOut: z.string().datetime().optional(),
    // Admin break override in minutes (see lib/breaks.ts): replaces the computed deduction and
    // is final — no allowance on top. Omit to use the shift's recorded breaks.
    breakOverrideMinutes: z
        .union([z.number(), z.string().trim().min(1)])
        .transform(Number)
        .pipe(z.number().min(0))
        .optional(),
    rushLevel: z.string().optional(),
    customersSampled: z
        .union([z.number(), z.string()])
        .transform(Number)
        .pipe(z.number().int().min(0))
        .default(0),
    receiptTotal: z
        .union([z.number(), z.string()])
        .transform(Number)
        .pipe(z.number().min(0))
        .default(0),
    reimbursementTotal: z
        .union([z.number(), z.string()])
        .transform(Number)
        .pipe(z.number().min(0))
        .default(0),
    comments: z.string().max(2000).optional(),
    managerNote: z.string().max(2000).optional(),
    inventoryData: z.record(z.string(), z.any()).optional(),
});

// ─── Messages ────────────────────────────────────────────────────────────────

export const messageSchema = z.object({
    content: z
        .string()
        .min(1, "Message cannot be empty")
        .max(2000, "Message cannot exceed 2000 characters"),
    threadId: z.string().optional(),
    recipientId: z.string().optional(),
    type: z.string().optional(),
});

// ─── Generic validator ───────────────────────────────────────────────────────

/**
 * Parse and validate data against a Zod schema.
 * Throws a ZodError on failure — handleApiError() catches it and returns 400.
 */
export function validate<T>(schema: z.ZodSchema<T>, data: unknown): T {
    return schema.parse(data);
}
