import { NextResponse } from "next/server";
import { getAdminClient } from "@/lib/supabase";

export async function POST(req: Request) {
  try {
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const admin = getAdminClient();
    const { data: { user }, error: authErr } = await admin.auth.getUser(token);
    if (authErr || !user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    // Fetch profile
    const { data: profile, error: profileErr } = await admin
      .from("profiles")
      .select("is_excluded, role, school_id")
      .eq("id", user.id)
      .single();

    if (profileErr || profile.is_excluded === true || profile.role !== 'player') {
      return NextResponse.json({ success: true, message: "Skipped" });
    }

    const { sessionId, subject, examType, answers } = await req.json();

    if (!sessionId || !answers || !Array.isArray(answers)) {
      return NextResponse.json({ error: "Invalid body" }, { status: 400 });
    }

    // Lookup all questions to verify correctness
    const questionIds = answers.map((a: any) => a.questionId);
    const { data: dbQuestions, error: qErr } = await admin
      .from("questions")
      .select("id, subject, correct_answer")
      .in("id", questionIds);

    if (qErr) throw qErr;

    const questionMap = new Map(dbQuestions?.map(q => [q.id, q]));
    let score = 0;
    const attempts = [];

    for (const ans of answers) {
      const q = questionMap.get(ans.questionId);
      if (!q) continue; // Skip unknown IDs as requested

      // Map index 0-4 to option_a to option_e
      const selectedLetter = String.fromCharCode(97 + ans.selectedIndex); // a, b, c, d, e
      const isCorrect = q.correct_answer?.toLowerCase() === selectedLetter;
      
      if (isCorrect) score++;

      attempts.push({
        user_id: user.id,
        source: 'practice',
        session_id: sessionId,
        question_id: q.id,
        subject: q.subject,
        selected: selectedLetter.toUpperCase(), // Store as A, B, C, D, E
        is_correct: isCorrect,
        time_ms: ans.timeMs
      });
    }

    // Write attempts - ignore duplicates
    if (attempts.length > 0) {
      const { error: attemptErr } = await admin
        .from("hof_question_attempts")
        .upsert(attempts, { onConflict: "user_id,source,session_id,question_id", ignoreDuplicates: true });
      if (attemptErr) throw attemptErr;
    }

    // Write to student_progress
    const { error: progressErr } = await admin.from('student_progress').insert({
      user_id: user.id,
      school_id: profile.school_id || null,
      subject: subject || 'Practice',
      exam_type: examType || null,
      score: score,
      total_questions: answers.length,
      played_at: new Date().toISOString()
    });

    if (progressErr) throw progressErr;

    return NextResponse.json({ success: true, score, total: answers.length });
  } catch (err) {
    console.error("Practice submit error:", err);
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
