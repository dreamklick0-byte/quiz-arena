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

    const { roomCode, answers } = await req.json();
    if (!roomCode || !answers || !Array.isArray(answers)) {
      return NextResponse.json({ error: "Invalid body" }, { status: 400 });
    }

    // 2. Load battle_rooms by room_code. Require max_players = 2, host_id and guest_id set
    const { data: room, error: roomErr } = await admin
      .from("battle_rooms")
      .select("*")
      .eq("room_code", roomCode)
      .single();

    if (roomErr || !room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
    
    // Require max_players = 2
    if (room.max_players !== 2) {
      return NextResponse.json({ error: "Only 2-player battles count" }, { status: 403 });
    }
    
    if (!room.host_id || !room.guest_id) {
      return NextResponse.json({ error: "Room is not a valid 2-player battle" }, { status: 403 });
    }

    const isHost = room.host_id === user.id;
    const isGuest = room.guest_id === user.id;
    if (!isHost && !isGuest) {
      return NextResponse.json({ error: "Not a player in this room" }, { status: 403 });
    }

    const opponentId = isHost ? room.guest_id : room.host_id;

    // 3. Look up questionIds and verify subject
    const questionIds = answers.map((a: any) => a.questionId);
    const { data: dbQuestions, error: qErr } = await admin
      .from("questions")
      .select("id, subject, correct_answer, option_a, option_b, option_c, option_d, option_e")
      .in("id", questionIds);

    if (qErr) throw qErr;
    
    const questionMap = new Map(dbQuestions?.map(q => [q.id, q]));
    
    // Reject unknown IDs as per instructions
    for (const ans of answers) {
      if (!questionMap.has(ans.questionId)) {
        return NextResponse.json({ error: `Unknown question ID: ${ans.questionId}` }, { status: 400 });
      }
    }

    const attempts = [];
    
    for (const ans of answers) {
      const q = questionMap.get(ans.questionId);
      if (!q) continue;

      // Check subject match
      if (q.subject?.toLowerCase() !== room.subject?.toLowerCase()) {
        continue;
      }

      // 4. Correctness decision: index 0 to 4 maps to option_a to option_e
      // index 0 -> option_a, 1 -> option_b, etc.
      const selectedLetter = String.fromCharCode(97 + ans.selectedIndex); // a, b, c, d, e
      const isCorrect = q.correct_answer?.toLowerCase() === selectedLetter;
      
      attempts.push({
        user_id: user.id,
        source: 'battle',
        session_id: roomCode,
        question_id: q.id,
        opponent_id: opponentId,
        subject: q.subject,
        selected: selectedLetter.toUpperCase(),
        is_correct: isCorrect,
        time_ms: ans.timeMs
      });
    }

    // Write attempts with upsert ignoreDuplicates
    if (attempts.length > 0) {
      const { error: attemptErr } = await admin
        .from("hof_question_attempts")
        .upsert(attempts, { onConflict: "user_id,source,session_id,question_id", ignoreDuplicates: true });
      if (attemptErr) throw attemptErr;
    }

    // 5. Read both players' attempt rows to check validity
    const { data: allAttempts, error: allErr } = await admin
      .from("hof_question_attempts")
      .select("user_id, is_correct, time_ms")
      .eq("source", "battle")
      .eq("session_id", roomCode);

    if (allErr) throw allErr;

    const playerA = room.host_id;
    const playerB = room.guest_id;
    const attemptsA = allAttempts.filter(a => a.user_id === playerA);
    const attemptsB = allAttempts.filter(a => a.user_id === playerB);

    // Min 5 answers requirement (use config.min_battle_answers if it exists, otherwise 5)
    let minAnswers = 5;
    const { data: config } = await admin
      .from("platform_settings")
      .select("value")
      .eq("key", "min_battle_answers")
      .maybeSingle();
    
    if (config?.value) {
      const parsed = parseInt(config.value);
      if (!isNaN(parsed)) minAnswers = parsed;
    }

    if (attemptsA.length >= minAnswers && attemptsB.length >= minAnswers) {
      const scoreA = attemptsA.filter(a => a.is_correct).length;
      const scoreB = attemptsB.filter(a => a.is_correct).length;
      const timeA = attemptsA.reduce((sum, a) => sum + (a.time_ms || 0), 0);
      const timeB = attemptsB.reduce((sum, a) => sum + (a.time_ms || 0), 0);

      let winnerId = null;
      if (scoreA > scoreB) winnerId = playerA;
      else if (scoreB > scoreA) winnerId = playerB;
      else if (timeA < timeB) winnerId = playerA;
      else if (timeB < timeA) winnerId = playerB;

      // Insert one row into hof_valid_battles with ignoreDuplicates on room_code
      await admin.from("hof_valid_battles").upsert({
        room_code: roomCode,
        player_a: playerA,
        player_b: playerB,
        winner_id: winnerId,
        completed_at: new Date().toISOString()
      }, { onConflict: "room_code", ignoreDuplicates: true });
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Battle submit error:", err);
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
