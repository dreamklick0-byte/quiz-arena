import { NextResponse } from "next/server";
import { getAdminClient } from "@/lib/supabase";

export async function POST(req: Request) {
  try {
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const admin = getAdminClient();
    const { data: { user }, error: authErr } = await admin.auth.getUser(token);
    if (authErr || !user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    // Fetch profile to check exclusions
    const { data: profile, error: profileErr } = await admin
      .from("profiles")
      .select("is_excluded, role")
      .eq("id", user.id)
      .single();

    if (profileErr || profile.is_excluded === true || profile.role !== 'player') {
      return NextResponse.json({ success: true, message: "Skipped" });
    }

    // Compute today in Africa/Lagos
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());

    // Upsert into hof_daily_attendance
    const { error: upsertErr } = await admin
      .from("hof_daily_attendance")
      .upsert(
        { user_id: user.id, lagos_date: today },
        { onConflict: "user_id,lagos_date", ignoreDuplicates: true }
      );

    if (upsertErr) throw upsertErr;

    return NextResponse.json({ success: true, date: today });
  } catch (err) {
    console.error("Attendance check-in error:", err);
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
