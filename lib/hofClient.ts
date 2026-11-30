import { getSupabaseClient } from "@/lib/supabase";

export async function checkInOnce() {
  try {
    const supabase = getSupabaseClient();
    const { data: { session } } = await supabase.auth.getSession();
    const token = session?.access_token;
    if (!token) return;

    // Compute today in Africa/Lagos for local check
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
    const lastCheck = localStorage.getItem("hofCheckin");
    
    if (lastCheck === today) return;

    const res = await fetch("/api/hof/checkin", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
    });

    const data = await res.json();
    if (data.success) {
      localStorage.setItem("hofCheckin", today);
    }
  } catch (err) {
    // Must never throw
    console.error("checkInOnce error:", err);
  }
}

/** 
 * Practice session data type for server submission
 */
export type PracticeSubmission = {
  sessionId: string;
  subject: string;
  examType: string;
  answers: {
    questionId: string;
    selectedIndex: number;
    timeMs: number;
  }[];
};

export async function submitPracticeResult(payload: PracticeSubmission) {
  const supabase = getSupabaseClient();
  const { data: { session } } = await supabase.auth.getSession();
  const token = session?.access_token;
  if (!token) throw new Error("Not logged in");

  const res = await fetch("/api/hof/practice-submit", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || "Practice submission failed");
  return json;
}

export type BattleSubmission = {
  roomCode: string;
  answers: {
    questionId: string;
    selectedIndex: number;
    timeMs: number;
  }[];
};

export async function submitBattleResult(payload: BattleSubmission) {
  try {
    const supabase = getSupabaseClient();
    const { data: { session } } = await supabase.auth.getSession();
    const token = session?.access_token;
    if (!token) return;

    await fetch("/api/hof/battle-submit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error("submitBattleResult error:", err);
  }
}
