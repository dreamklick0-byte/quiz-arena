import { NextResponse } from "next/server";
import { getAdminClient } from "@/lib/supabase";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const admin = getAdminClient();

    // 1. Find the newest competition (open or published)
    const { data: comp, error: compErr } = await admin
      .from("hof_competitions")
      .select("id, is_dry_run")
      .in("status", ["open", "published"])
      .order("month", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (compErr) throw compErr;
    if (!comp) return NextResponse.json({ leaderboard: [], dry_run: false });

    // 2. Fetch top 50 scores
    const { data: scores, error: scoresErr } = await admin
      .from("hof_scores")
      .select("user_id, total, rank, prev_rank")
      .eq("competition_id", comp.id)
      .order("rank", { ascending: true })
      .limit(50);

    if (scoresErr) throw scoresErr;
    if (!scores || scores.length === 0) {
      return NextResponse.json({ leaderboard: [], dry_run: comp.is_dry_run === true });
    }

    // 3. Fetch display names for these users
    const userIds = scores.map(s => s.user_id);
    const { data: profiles, error: profilesErr } = await admin
      .from("profiles")
      .select("id, display_name")
      .in("id", userIds);

    if (profilesErr) throw profilesErr;

    // 4. Map names to scores
    const profileMap = new Map(profiles?.map(p => [p.id, p.display_name]));

    const leaderboard = scores.map(s => ({
      display_name: profileMap.get(s.user_id) || "Player",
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
