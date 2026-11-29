import {
  getStaffCreationAdminState,
  getStaffCreationAuthState,
} from "./staff-creation-access";
import { validateStaffPayload } from "./staff-validation";
import type { StaffRole } from "./staff-validation";

export interface StaffCreationUser {
  id: string;
}

export interface StaffCreationStaffRecord {
  hotel_id: string;
  role?: unknown;
  is_active?: unknown;
}

export interface StaffCreationAuthResult {
  user: StaffCreationUser | null;
  error: unknown;
}

export interface StaffCreationStaffLookup {
  staff: StaffCreationStaffRecord | null;
  error: unknown;
}

export interface StaffCreationAdminOperations {
  siteUrl: string;
  findExistingStaff(
    hotelId: string,
    email: string
  ): Promise<{ exists: boolean; error: unknown }>;
  inviteUser(
    email: string,
    redirectTo: string
  ): Promise<{ user: StaffCreationUser | null; error: unknown }>;
  insertStaff(input: {
    hotel_id: string;
    name: string;
    email: string;
    role: StaffRole;
    is_active: true;
    auth_user_id: string;
  }): Promise<{ staff: { id: string } | null; error: unknown }>;
  deleteUser(userId: string): Promise<{ error: unknown }>;
}

export interface StaffCreationContext {
  authenticate(): Promise<StaffCreationAuthResult>;
  findStaffForUser(userId: string): Promise<StaffCreationStaffLookup>;
  createAdminOperations(): StaffCreationAdminOperations;
}

export interface StaffCreationDependencies {
  createContext(): Promise<StaffCreationContext>;
  logFailure(stage: string, error: unknown): void;
}

export type StaffCreationResponseBody =
  | { error: string }
  | { success: true; staff_id: string; message: string };

export interface StaffCreationResponse {
  status: number;
  body: StaffCreationResponseBody;
  headers?: Record<string, string>;
}

const MAX_STAFF_CREATE_BODY_BYTES = 8 * 1024;

const SERVICE_UNAVAILABLE_HEADERS = {
  "Cache-Control": "no-store",
  "Retry-After": "30",
};

type JsonRequestBodyResult =
  | { ok: true; value: unknown }
  | { ok: false; status: 400 | 413; error: string };

function requestBodyTooLarge(): JsonRequestBodyResult {
  return {
    ok: false,
    status: 413,
    error: "Request body must be 8 KB or smaller.",
  };
}

async function readStaffCreateRequestBody(
  request: Request
): Promise<JsonRequestBodyResult> {
  const contentLength = request.headers.get("content-length");

  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) {
      return {
        ok: false,
        status: 400,
        error: "Content-Length header is invalid.",
      };
    }

    const declaredLength = Number(contentLength);
    if (!Number.isSafeInteger(declaredLength)) {
      return {
        ok: false,
        status: 400,
        error: "Content-Length header is invalid.",
      };
    }

    if (declaredLength > MAX_STAFF_CREATE_BODY_BYTES) {
      try {
        await request.body?.cancel();
      } catch {
        // The request is already being rejected.
      }
      return requestBodyTooLarge();
    }
  }

  if (!request.body) {
    return {
      ok: false,
      status: 400,
      error: "Request body must be valid JSON.",
    };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;
      if (totalBytes > MAX_STAFF_CREATE_BODY_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // The request is already being rejected.
        }
        return requestBodyTooLarge();
      }

      chunks.push(value);
    }
  } catch {
    return {
      ok: false,
      status: 400,
      error: "Request body could not be read.",
    };
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let decodedBody: string;
  try {
    decodedBody = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return {
      ok: false,
      status: 400,
      error: "Request body must contain valid UTF-8 JSON.",
    };
  }

  try {
    return { ok: true, value: JSON.parse(decodedBody) };
  } catch {
    return {
      ok: false,
      status: 400,
      error: "Request body must be valid JSON.",
    };
  }
}

function serviceUnavailableResponse(): StaffCreationResponse {
  return {
    status: 503,
    body: { error: "Staff service is temporarily unavailable. Please try again." },
    headers: SERVICE_UNAVAILABLE_HEADERS,
  };
}

function errorResponse(status: number, error: string): StaffCreationResponse {
  return { status, body: { error } };
}

export async function handleStaffCreate(
  request: Request,
  dependencies: StaffCreationDependencies
): Promise<StaffCreationResponse> {
  try {
    const parsedBody = await readStaffCreateRequestBody(request);
    if (!parsedBody.ok) {
      return errorResponse(parsedBody.status, parsedBody.error);
    }

    const validation = validateStaffPayload(parsedBody.value);
    if (!validation.valid) {
      return errorResponse(400, validation.error);
    }

    const { name, email, role } = validation.value;
    const context = await dependencies.createContext();
    let auth: StaffCreationAuthResult;
    try {
      auth = await context.authenticate();
    } catch (error) {
      dependencies.logFailure("Supabase Auth lookup", error);
      return serviceUnavailableResponse();
    }
    const authState = getStaffCreationAuthState(auth.error, auth.user);

    if (authState === "unavailable") {
      dependencies.logFailure("Supabase Auth lookup", auth.error);
      return serviceUnavailableResponse();
    }

    if (authState === "unauthenticated" || !auth.user) {
      return errorResponse(401, "You must be logged in.");
    }

    let adminLookup: StaffCreationStaffLookup;
    try {
      adminLookup = await context.findStaffForUser(auth.user.id);
    } catch (error) {
      dependencies.logFailure("admin staff lookup", error);
      return serviceUnavailableResponse();
    }
    const adminState = getStaffCreationAdminState(
      adminLookup.error,
      adminLookup.staff
    );

    if (adminState === "unavailable") {
      dependencies.logFailure("admin staff lookup", adminLookup.error);
      return serviceUnavailableResponse();
    }

    if (adminState === "forbidden" || !adminLookup.staff) {
      return errorResponse(
        403,
        "Only active admins can create staff accounts."
      );
    }

    // Do not construct a service-role client until the caller is authorized.
    const admin = context.createAdminOperations();
    let existing: { exists: boolean; error: unknown };
    try {
      existing = await admin.findExistingStaff(
        adminLookup.staff.hotel_id,
        email
      );
    } catch (error) {
      dependencies.logFailure("existing staff lookup", error);
      return serviceUnavailableResponse();
    }

    if (existing.error !== null && existing.error !== undefined) {
      dependencies.logFailure("existing staff lookup", existing.error);
      return serviceUnavailableResponse();
    }

    if (existing.exists) {
      return errorResponse(
        409,
        "A staff member with this email already exists."
      );
    }

    let invitation: { user: StaffCreationUser | null; error: unknown };
    try {
      invitation = await admin.inviteUser(
        email,
        admin.siteUrl + "/auth/callback"
      );
    } catch (error) {
      dependencies.logFailure("staff invitation", error);
      return errorResponse(
        500,
        "Unable to send the staff invitation. Please try again."
      );
    }

    if (invitation.error || !invitation.user) {
      dependencies.logFailure(
        "staff invitation",
        invitation.error ?? new Error("Supabase did not return an invited user.")
      );
      return errorResponse(
        500,
        "Unable to send the staff invitation. Please try again."
      );
    }

    let inserted: { staff: { id: string } | null; error: unknown };
    try {
      inserted = await admin.insertStaff({
        hotel_id: adminLookup.staff.hotel_id,
        name,
        email,
        role,
        is_active: true,
        auth_user_id: invitation.user.id,
      });
    } catch (error) {
      // The database may have committed before the connection failed. Do not
      // delete the Auth user until the staff-row outcome can be established.
      dependencies.logFailure("staff record creation outcome unknown", error);
      return errorResponse(
        500,
        "Unable to confirm staff record creation. Check the staff list before retrying."
      );
    }

    if (inserted.error || !inserted.staff) {
      dependencies.logFailure(
        "staff record creation",
        inserted.error ?? new Error("Supabase did not return a staff record.")
      );

      try {
        const cleanup = await admin.deleteUser(invitation.user.id);
        if (cleanup.error) {
          dependencies.logFailure(
            "invited Auth user cleanup",
            cleanup.error
          );
        }
      } catch (cleanupError) {
        dependencies.logFailure(
          "invited Auth user cleanup",
          cleanupError
        );
      }

      return errorResponse(
        500,
        "Unable to create the staff record. Please try again."
      );
    }

    return {
      status: 200,
      body: {
        success: true,
        staff_id: inserted.staff.id,
        message: "Staff account created and invitation sent.",
      },
    };
  } catch (error) {
    dependencies.logFailure("unexpected staff creation failure", error);
    return errorResponse(500, "Unexpected server error.");
  }
}
