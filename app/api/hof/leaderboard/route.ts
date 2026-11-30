import { NextResponse } from "next/server";
import { getAdminClient } from "@/lib/supabase";

export async function GET(req: Request) {
  try {
    const admin = getAdminClient();

    // 1. Find the open competition
    const { data: comp, error: compErr } = await admin
      .from("hof_competitions")
      .select("id, is_dry_run")
      .eq("status", "open")
      .order("month", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (compErr) throw compErr;
    if (!comp) return NextResponse.json({ leaderboard: [], dry_run: false });

    // 2. Fetch top 50 scores with profile display_name
    const { data: scores, error: scoresErr } = await admin
      .from("hof_scores")
      .select(`
        total,
        rank,
        prev_rank,
        profiles (
          display_name
        )
      `)
      .eq("competition_id", comp.id)
      .order("rank", { ascending: true })
      .limit(50);

    if (scoresErr) throw scoresErr;

    const leaderboard = (scores || []).map(s => ({
      display_name: (s.profiles as any)?.display_name || "Player",
      total: s.total,
      rank: s.rank,
      prev_rank: s.prev_rank,
      provisional: true
    }));

    return NextResponse.json({
      leaderboard,
      dry_run: comp.is_dry_run === true
    });

  } catch (err) {
    console.error("HOF leaderboard error:", err);
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
