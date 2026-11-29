import assert from "node:assert/strict";
import { describe, it } from "node:test";

import staffCreateHandler from "../.test-build/staff-create-handler.js";

const { handleStaffCreate } = staffCreateHandler;
const validPayload = {
  name: "Asha Patil",
  email: "ASHA@example.com",
  role: "waiter",
};

function createRequest(body = validPayload, headers = {}) {
  const serialized = typeof body === "string" ? body : JSON.stringify(body);
  return new Request("https://dineflow.example/api/staff/create", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: serialized,
  });
}

function createStreamingRequest(chunks) {
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(
          typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk
        );
      }
      controller.close();
    },
  });

  return new Request("https://dineflow.example/api/staff/create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: stream,
    duplex: "half",
  });
}

function createFixture(overrides = {}) {
  const calls = {
    createContext: 0,
    authenticate: 0,
    findStaffForUser: 0,
    createAdminOperations: 0,
    findExistingStaff: [],
    inviteUser: [],
    insertStaff: [],
    deleteUser: [],
    logs: [],
  };

  const admin = {
    siteUrl: "https://dineflow.example",
    async findExistingStaff(hotelId, email) {
      calls.findExistingStaff.push({ hotelId, email });
      if (overrides.existingLookupThrows) throw new Error("lookup unavailable");
      return overrides.existingResult ?? { exists: false, error: null };
    },
    async inviteUser(email, redirectTo) {
      calls.inviteUser.push({ email, redirectTo });
      if (overrides.inviteThrows) throw new Error("invite unavailable");
      return overrides.invitationResult ?? {
        user: { id: "auth-user-new" },
        error: null,
      };
    },
    async insertStaff(input) {
      calls.insertStaff.push(input);
      if (overrides.insertThrows) throw new Error("insert unavailable");
      return overrides.insertResult ?? {
        staff: { id: "staff-new" },
        error: null,
      };
    },
    async deleteUser(userId) {
      calls.deleteUser.push(userId);
      if (overrides.cleanupThrows) throw new Error("cleanup unavailable");
      return overrides.cleanupResult ?? { error: null };
    },
  };

  const context = {
    async authenticate() {
      calls.authenticate += 1;
      if (overrides.authThrows) throw new Error("auth network failure");
      return overrides.authResult ?? {
        user: { id: "admin-auth-user" },
        error: null,
      };
    },
    async findStaffForUser(userId) {
      calls.findStaffForUser += 1;
      calls.adminLookupUserId = userId;
      if (overrides.staffLookupThrows) throw new Error("staff lookup network failure");
      return overrides.staffResult ?? {
        staff: { hotel_id: "hotel-1", role: "admin", is_active: true },
        error: null,
      };
    },
    createAdminOperations() {
      calls.createAdminOperations += 1;
      return admin;
    },
  };

  return {
    calls,
    dependencies: {
      async createContext() {
        calls.createContext += 1;
        if (overrides.contextThrows) throw new Error("context unavailable");
        return context;
      },
      logFailure(stage, error) {
        calls.logs.push({ stage, error });
      },
    },
  };
}

describe("POST /api/staff/create flow", () => {
  it("rejects an oversized declared content length before creating Supabase clients", async () => {
    const { dependencies, calls } = createFixture();
    const body = JSON.stringify({ ...validPayload, padding: "x".repeat(9000) });
    const byteLength = new TextEncoder().encode(body).byteLength;
    const result = await handleStaffCreate(
      createRequest(body, { "content-length": String(byteLength) }),
      dependencies
    );

    assert.ok(byteLength > 8 * 1024);
    assert.equal(result.status, 413);
    assert.deepEqual(result.body, {
      error: "Request body must be 8 KB or smaller.",
    });
    assert.equal(calls.createContext, 0);
  });

  it("rejects an oversized streamed body when content length is absent", async () => {
    const { dependencies, calls } = createFixture();
    const result = await handleStaffCreate(
      createStreamingRequest(["x".repeat(4096), "y".repeat(4097)]),
      dependencies
    );

    assert.equal(result.status, 413);
    assert.equal(calls.createContext, 0);
  });

  it("accepts a request body exactly at the size limit", async () => {
    const { dependencies } = createFixture();
    const emptyBody = JSON.stringify({ ...validPayload, padding: "" });
    const paddingLength =
      8 * 1024 - new TextEncoder().encode(emptyBody).byteLength;
    const body = JSON.stringify({
      ...validPayload,
      padding: "x".repeat(paddingLength),
    });

    assert.equal(new TextEncoder().encode(body).byteLength, 8 * 1024);
    const result = await handleStaffCreate(createRequest(body), dependencies);
    assert.equal(result.status, 200);
  });

  it("rejects invalid UTF-8 before creating Supabase clients", async () => {
    const { dependencies, calls } = createFixture();
    const result = await handleStaffCreate(
      createStreamingRequest([new Uint8Array([0xff, 0xfe])]),
      dependencies
    );

    assert.equal(result.status, 400);
    assert.deepEqual(result.body, {
      error: "Request body must contain valid UTF-8 JSON.",
    });
    assert.equal(calls.createContext, 0);
  });

  it("rejects malformed JSON before creating Supabase clients", async () => {
    const { dependencies, calls } = createFixture();
    const result = await handleStaffCreate(createRequest("{"), dependencies);
    assert.equal(result.status, 400);
    assert.equal(calls.createContext, 0);
  });

  it("rejects invalid payloads before authentication", async () => {
    const { dependencies, calls } = createFixture();
    const result = await handleStaffCreate(createRequest({ ...validPayload, role: "owner" }), dependencies);
    assert.equal(result.status, 400);
    assert.equal(calls.createContext, 0);
  });

  it("returns 401 when no authenticated session exists", async () => {
    const { dependencies, calls } = createFixture({
      authResult: { user: null, error: null },
    });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 401);
    assert.equal(calls.findStaffForUser, 0);
    assert.equal(calls.createAdminOperations, 0);
  });

  it("returns retryable 503 when Supabase Auth is unavailable", async () => {
    const { dependencies, calls } = createFixture({
      authResult: { user: null, error: { status: 503, code: "AUTH_DOWN" } },
    });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 503);
    assert.equal(result.headers?.["Retry-After"], "30");
    assert.equal(result.headers?.["Cache-Control"], "no-store");
    assert.equal(calls.logs[0].stage, "Supabase Auth lookup");
  });

  it("returns retryable 503 when the Auth client throws", async () => {
    const { dependencies, calls } = createFixture({ authThrows: true });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 503);
    assert.equal(calls.logs[0].stage, "Supabase Auth lookup");
  });

  it("returns retryable 503 when the admin lookup throws", async () => {
    const { dependencies, calls } = createFixture({ staffLookupThrows: true });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 503);
    assert.equal(calls.logs[0].stage, "admin staff lookup");
  });

  it("returns 403 when the authenticated user has no staff record", async () => {
    const { dependencies, calls } = createFixture({
      staffResult: { staff: null, error: null },
    });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 403);
    assert.equal(calls.createAdminOperations, 0);
  });

  it("returns 403 for inactive admins", async () => {
    const { dependencies, calls } = createFixture({
      staffResult: {
        staff: { hotel_id: "hotel-1", role: "admin", is_active: false },
        error: null,
      },
    });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 403);
    assert.equal(calls.createAdminOperations, 0);
  });

  it("returns 403 for non-admin staff", async () => {
    const { dependencies, calls } = createFixture({
      staffResult: {
        staff: { hotel_id: "hotel-1", role: "waiter", is_active: true },
        error: null,
      },
    });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 403);
    assert.equal(calls.createAdminOperations, 0);
  });

  it("returns retryable 503 when the admin staff lookup fails", async () => {
    const { dependencies, calls } = createFixture({
      staffResult: { staff: null, error: { code: "PGRST000" } },
    });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 503);
    assert.equal(result.headers?.["Retry-After"], "30");
    assert.equal(calls.createAdminOperations, 0);
  });

  it("returns retryable 503 when duplicate-email lookup fails", async () => {
    const { dependencies, calls } = createFixture({
      existingResult: { exists: false, error: { code: "PGRST000" } },
    });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 503);
    assert.equal(result.headers?.["Retry-After"], "30");
    assert.deepEqual(result.body, { error: "Staff service is temporarily unavailable. Please try again." });
    assert.equal(calls.inviteUser.length, 0);
    assert.equal(calls.logs[0].stage, "existing staff lookup");
  });

  it("returns retryable 503 when the duplicate lookup throws", async () => {
    const { dependencies, calls } = createFixture({ existingLookupThrows: true });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 503);
    assert.equal(result.headers?.["Retry-After"], "30");
    assert.equal(calls.inviteUser.length, 0);
    assert.equal(calls.logs[0].stage, "existing staff lookup");
  });

  it("returns 409 and does not invite an existing staff email", async () => {
    const { dependencies, calls } = createFixture({
      existingResult: { exists: true, error: null },
    });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 409);
    assert.equal(calls.inviteUser.length, 0);
  });

  it("returns a generic error when the invitation provider fails", async () => {
    const { dependencies, calls } = createFixture({
      invitationResult: { user: null, error: { code: "MAIL_PROVIDER_ERROR" } },
    });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 500);
    assert.deepEqual(result.body, {
      error: "Unable to send the staff invitation. Please try again.",
    });
    assert.equal(calls.logs[0].stage, "staff invitation");
  });

  it("returns a generic error when the invitation call throws", async () => {
    const { dependencies, calls } = createFixture({ inviteThrows: true });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 500);
    assert.equal(calls.logs[0].stage, "staff invitation");
    assert.equal(calls.insertStaff.length, 0);
  });

  it("does not insert a staff record when the invite returns no user", async () => {
    const { dependencies, calls } = createFixture({
      invitationResult: { user: null, error: null },
    });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 500);
    assert.equal(calls.insertStaff.length, 0);
  });

  it("deletes the invited Auth user when staff insertion fails", async () => {
    const { dependencies, calls } = createFixture({
      insertResult: { staff: null, error: { code: "INSERT_FAILED" } },
    });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 500);
    assert.deepEqual(calls.deleteUser, ["auth-user-new"]);
  });

  it("does not delete the invited user when an insert exception leaves commit status unknown", async () => {
    const { dependencies, calls } = createFixture({ insertThrows: true });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 500);
    assert.deepEqual(result.body, {
      error: "Unable to confirm staff record creation. Check the staff list before retrying.",
    });
    assert.deepEqual(calls.deleteUser, []);
    assert.equal(calls.logs[0].stage, "staff record creation outcome unknown");
  });

  it("reports cleanup errors without changing the original insert failure response", async () => {
    const { dependencies, calls } = createFixture({
      insertResult: { staff: null, error: { code: "INSERT_FAILED" } },
      cleanupResult: { error: { code: "DELETE_FAILED" } },
    });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 500);
    assert.equal(calls.logs.some((entry) => entry.stage === "invited Auth user cleanup"), true);
  });

  it("contains a thrown cleanup error after an insert failure", async () => {
    const { dependencies, calls } = createFixture({
      insertResult: { staff: null, error: { code: "INSERT_FAILED" } },
      cleanupThrows: true,
    });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 500);
    assert.equal(calls.logs.some((entry) => entry.stage === "invited Auth user cleanup"), true);
  });

  it("creates the staff record with normalized input and the invitation callback", async () => {
    const { dependencies, calls } = createFixture();
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, {
      success: true,
      staff_id: "staff-new",
      message: "Staff account created and invitation sent.",
    });
    assert.deepEqual(calls.inviteUser, [{
      email: "asha@example.com",
      redirectTo: "https://dineflow.example/auth/callback",
    }]);
    assert.deepEqual(calls.insertStaff, [{
      hotel_id: "hotel-1",
      name: "Asha Patil",
      email: "asha@example.com",
      role: "waiter",
      is_active: true,
      auth_user_id: "auth-user-new",
    }]);
  });

  it("returns a generic 500 for unexpected dependency exceptions", async () => {
    const { dependencies, calls } = createFixture({ contextThrows: true });
    const result = await handleStaffCreate(createRequest(), dependencies);
    assert.equal(result.status, 500);
    assert.deepEqual(result.body, { error: "Unexpected server error." });
    assert.equal(calls.logs[0].stage, "unexpected staff creation failure");
  });
});
