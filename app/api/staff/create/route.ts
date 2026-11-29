import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { escapePostgrestIlikePattern } from "@/lib/postgrest-patterns";
import {
  getStaffCreationAdminEnvironment,
  getSupabasePublicEnvironment,
} from "@/lib/env";
import { handleStaffCreate } from "@/lib/staff-create-handler";

function logSupabaseFailure(stage: string, error: unknown) {
  const details: { code?: string; status?: number } = {};

  if (typeof error === "object" && error !== null) {
    if ("code" in error && typeof error.code === "string") {
      details.code = error.code;
    }

    if ("status" in error && typeof error.status === "number") {
      details.status = error.status;
    }
  }

  // Avoid logging raw provider messages, request headers, or session tokens.
  console.error("[staff-create] " + stage + " failed", details);
}

export async function POST(request: Request) {
  const result = await handleStaffCreate(request, {
    createContext: async () => {
      const publicEnvironment = getSupabasePublicEnvironment(process.env);
      const cookieStore = await cookies();
      const supabase = createServerClient(
        publicEnvironment.url,
        publicEnvironment.publishableKey,
        {
          cookies: {
            getAll() {
              return cookieStore.getAll();
            },
            setAll(cookiesToSet) {
              try {
                cookiesToSet.forEach(({ name, value, options }) => {
                  cookieStore.set(name, value, options);
                });
              } catch {
                // Cookie refresh is not required here.
              }
            },
          },
        }
      );

      return {
        authenticate: async () => {
          const {
            data: { user },
            error,
          } = await supabase.auth.getUser();
          return { user: user ? { id: user.id } : null, error };
        },
        findStaffForUser: async (userId: string) => {
          const { data, error } = await supabase
            .from("staff")
            .select("id, hotel_id, role, is_active")
            .eq("auth_user_id", userId)
            .maybeSingle();

          return {
            staff: data
              ? {
                  hotel_id: data.hotel_id,
                  role: data.role,
                  is_active: data.is_active,
                }
              : null,
            error,
          };
        },
        createAdminOperations: () => {
          const adminEnvironment = getStaffCreationAdminEnvironment(process.env);
          const adminSupabase = createClient(
            publicEnvironment.url,
            adminEnvironment.serviceRoleKey
          );

          return {
            siteUrl: adminEnvironment.siteUrl,
            findExistingStaff: async (hotelId: string, email: string) => {
              const { data, error } = await adminSupabase
                .from("staff")
                .select("id")
                .eq("hotel_id", hotelId)
                .ilike("email", escapePostgrestIlikePattern(email))
                .maybeSingle();

              return { exists: Boolean(data), error };
            },
            inviteUser: async (email: string, redirectTo: string) => {
              const { data, error } = await adminSupabase.auth.admin.inviteUserByEmail(
                email,
                { redirectTo }
              );
              return {
                user: data.user ? { id: data.user.id } : null,
                error,
              };
            },
            insertStaff: async (input: {
              hotel_id: string;
              name: string;
              email: string;
              role: "admin" | "waiter" | "kitchen" | "billing";
              is_active: true;
              auth_user_id: string;
            }) => {
              const { data, error } = await adminSupabase
                .from("staff")
                .insert(input)
                .select("id")
                .single();
              return {
                staff: data ? { id: data.id } : null,
                error,
              };
            },
            deleteUser: async (userId: string) => {
              const { error } = await adminSupabase.auth.admin.deleteUser(userId);
              return { error };
            },
          };
        },
      };
    },
    logFailure: logSupabaseFailure,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: result.headers,
  });
}
