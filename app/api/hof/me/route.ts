import { NextResponse } from "next/server";
import { getAdminClient } from "@/lib/supabase";

export async function GET(req: Request) {
  try {
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const admin = getAdminClient();
    const { data: { user }, error: authErr } = await admin.auth.getUser(token);
    if (authErr || !user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    // 1. Find the open competition (status 'open', newest month)
    const { data: comp, error: compErr } = await admin
      .from("hof_competitions")
      .select("*")
      .eq("status", "open")
      .order("month", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (compErr) throw compErr;
    if (!comp) return NextResponse.json({ competition: null });

    // 2. Check if we need to recompute
    const { data: latestScore } = await admin
      .from("hof_scores")
      .select("computed_at")
      .eq("competition_id", comp.id)
      .order("computed_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    const now = new Date();
    const lastComputed = latestScore?.computed_at ? new Date(latestScore.computed_at) : null;
    const diffSeconds = lastComputed ? (now.getTime() - lastComputed.getTime()) / 1000 : Infinity;

    if (diffSeconds > 60) {
      // Call hof_compute through getAdminClient().rpc
      const { error: rpcErr } = await admin.rpc("hof_compute", { p_competition: comp.id });
      if (rpcErr) console.error("hof_compute RPC error:", rpcErr);
    }

    // 3. Get this student's score
    const { data: score, error: scoreErr } = await admin
      .from("hof_scores")
      .select("*")
      .eq("competition_id", comp.id)
      .eq("user_id", user.id)
      .maybeSingle();

    if (scoreErr) throw scoreErr;

    // 4. Get total participant count
    const { count: participantCount, error: countErr } = await admin
      .from("hof_scores")
      .select("*", { count: 'exact', head: true })
      .eq("competition_id", comp.id);

    if (countErr) throw countErr;

    return NextResponse.json({
      competition: {
        id: comp.id,
        month: comp.month,
        config: comp.config,
        dry_run: comp.is_dry_run === true
      },
      score: score || null,
      participantCount: participantCount || 0
    });

  } catch (err) {
    console.error("HOF me error:", err);
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
