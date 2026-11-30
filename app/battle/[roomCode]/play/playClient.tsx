"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import { getSupabaseClient } from "@/lib/supabase";
import { submitBattleResult } from "@/lib/hofClient";
import {
  getQuestionsForSubject,
  getSubjectMeta,
  type Question,
} from "@/app/data/practiceQuestions";

const TIMER_SECONDS = 120; // Global 2-minute timer
const TOTAL_QUESTIONS = 10;

type RoomRow = {
  id: string;
  room_code: string;
  status: string;
  subject: string;
  current_question: number;
  player1_finished: boolean;
  player2_finished: boolean;
  player3_finished: boolean;
  player4_finished: boolean;
  player1_time_seconds: number | null;
  player2_time_seconds: number | null;
  player3_time_seconds: number | null;
  player4_time_seconds: number | null;
  player1_score: number | null;
  player2_score: number | null;
  player3_score: number | null;
  player4_score: number | null;
  started_at: string | null;
  ends_at: string | null;
  [key: string]: any;
};

type PlayerRow = {
  id: string;
  room_id: string;
  player_name: string;
  score: number;
  finished: boolean;
  joined_at: string;
  user_id?: string;
};

export function BattlePlayClient({ roomCode }: { roomCode: string }) {
  const router = useRouter();
  const [room, setRoom] = useState<RoomRow | null>(null);
  const [players, setPlayers] = useState<PlayerRow[]>([]);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [error, setError] = useState<string | null>(null);

  const [index, setIndex] = useState(0);
  const [answered, setAnswered] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [sessionAnswers, setSessionAnswers] = useState<{questionId: string, selectedIndex: number, timeMs: number}[]>([])
  const lastActionTime = useRef<number>(Date.now())
  const [timedOut, setTimedOut] = useState(false);
  const [globalTimeLeft, setGlobalTimeLeft] = useState(TIMER_SECONDS);
  const [playerStartedAt, setPlayerStartedAt] = useState<number | null>(null);

  const playersRef = useRef<PlayerRow[]>([]);
  useEffect(() => {
    playersRef.current = players;
  }, [players]);

  const [playerId, setPlayerId] = useState<string | null>(null); 
 
  useEffect(() => { 
    const supabase = getSupabaseClient(); 
    supabase.auth.getUser().then(({ data }) => { 
      console.log('auth user:', data?.user?.id); 
      if (data?.user?.id) setPlayerId(data.user.id); 
    }); 
  }, []); 

  const playerName = useMemo(() => {
    return typeof window === "undefined"
      ? null
      : localStorage.getItem("playerName");
  }, []);

  const q = questions[index];
  const barPct = Math.min(100, (globalTimeLeft / TIMER_SECONDS) * 100);
  const headerProgress = ((index + 1) / TOTAL_QUESTIONS) * 100;

  const myPlayer = useMemo(() => {
    if (!playerId) return null;
    return players.find((p) => p.user_id === playerId || p.id === playerId) ?? null;
  }, [players, playerId]);

  const subjectMeta = room?.subject ? getSubjectMeta(room.subject) : undefined;
  const subjectTitle = subjectMeta?.title ?? room?.subject ?? "";
  const subjectEmoji = subjectMeta?.emoji ? `${subjectMeta.emoji} ` : "";

  const submitAnswer = useCallback(async (answerIndex: number | null) => { 
   if (!room?.id || !q) return; 
   const supabase = getSupabaseClient(); 
   const isCorrect = answerIndex !== null && answerIndex === q.correctIndex; 
 
   // Update room_players score for live updates (use user_id not playerId) 
   if (isCorrect && playerId) { 
     const { data: currentPlayer } = await supabase 
       .from("room_players") 
       .select("score") 
       .eq("room_id", room.id) 
       .eq("user_id", playerId) 
       .single(); 
 
     if (currentPlayer) { 
       await supabase 
         .from("room_players") 
         .update({ score: (currentPlayer.score ?? 0) + 1 }) 
         .eq("room_id", room.id) 
         .eq("user_id", playerId); 
     } 
   } 
 
   // Try to save to battle_answers — don't block if it fails 
   try { 
     await supabase.from("battle_answers").insert({ 
       room_code: room.room_code, 
       user_id: playerId, 
       question_index: index, 
       is_correct: isCorrect, 
     }); 
   } catch (e) { 
     console.warn("battle_answers insert failed (non-fatal):", e); 
   } 
 }, [room, playerId, q, index]); 

  const pickOption = async (i: number) => { 
    console.log('pickOption called, answered:', answered, 'index:', i); 
    if (answered) return; 
    setSelectedIndex(i); 
    setAnswered(true); 
    console.log('setAnswered(true) called'); 
    setTimedOut(false); 
    
    const timeMs = Date.now() - lastActionTime.current;
    if (q?.id) {
      setSessionAnswers(prev => [...prev, {
        questionId: q.id,
        selectedIndex: i,
        timeMs
      }]);
    }

    try { 
      await submitAnswer(i); 
    } catch (e: unknown) { 
      console.error("submitAnswer error:", e); 
      // Don't block UI even if submit fails 
    } 
  }; 

  const handleForceFinish = useCallback(async () => {
    const currentPlayers = playersRef.current;
    const myPlayerInRef = playerId ? currentPlayers.find(p => p.id === playerId) : null;
    
    if (!room?.id || !playerId || !myPlayerInRef || myPlayerInRef.finished) return;
    
    // HOF Submission
    submitBattleResult({
      roomCode,
      answers: sessionAnswers
    }).catch(console.error);

    const supabase = getSupabaseClient();
    
    // Find player index (1, 2, 3, or 4)
    // Get player position directly from DB instead of relying on local state 
    const { data: myPlayerRow } = await supabase 
      .from("room_players") 
      .select("id, user_id, joined_at") 
      .eq("room_id", room.id) 
      .eq("user_id", playerId) 
      .single(); 
    
    if (!myPlayerRow) { console.error("Player row not found"); return; } 
    
    const { data: allPlayers } = await supabase 
      .from("room_players") 
      .select("user_id, joined_at") 
      .eq("room_id", room.id) 
      .order("joined_at", { ascending: true }); 
    
    const myIdx = (allPlayers || []).findIndex(p => p.user_id === playerId) + 1; 
    if (myIdx <= 0) { console.error("Player index not found"); return; } 
    const playerKey = `player${myIdx}`;

    // 1. Calculate score from battle_answers for ALL questions
    const { data: answers } = await supabase
      .from("battle_answers")
      .select("is_correct, question_index")
      .eq("room_code", room.room_code)
      .eq("user_id", playerId);

    const finalScore = answers?.filter((a) => a.is_correct).length ?? 0;
    
    const finishedAt = Date.now();
    const timeTaken = playerStartedAt ? Math.round((finishedAt - playerStartedAt) / 1000) : 120;

    const updateData: Record<string, boolean | number> = {};
    updateData[`${playerKey}_finished`] = true;
    updateData[`${playerKey}_score`] = finalScore;
    updateData[`${playerKey}_time_seconds`] = timeTaken;

    try {
      await supabase
        .from("battle_rooms")
        .update(updateData)
        .eq("room_code", room.room_code);

      // Check if ALL players finished
      const { data: updatedRoom } = await supabase
        .from("battle_rooms")
        .select("*")
        .eq("room_code", room.room_code)
        .single();

      if (updatedRoom) {
        let allDone = true;
        for (let i = 1; i <= currentPlayers.length; i++) {
          if (!updatedRoom[`player${i}_finished`]) {
            allDone = false;
            break;
          }
        }

        if (allDone) {
          await supabase
            .from("battle_rooms")
            .update({ status: "finished", ends_at: new Date().toISOString() })
            .eq("room_code", room.room_code);
        }
      }
    } catch (e) {
      console.error("Error force finishing:", e);
    }
    // Always redirect after force finish 
    router.replace(`/battle/${roomCode}/results`);
  }, [room, playerId, playerStartedAt, router, roomCode]);

  const goNext = useCallback(async () => {
    console.log('goNext called, playerId:', playerId, 'room:', room?.id, 'index:', index); 
    if (!room?.id || !playerId) { 
      console.error('goNext blocked - missing room or playerId'); 
      return; 
    }
    
    if (!answered) {
      setAnswered(true);
      setTimedOut(true);
      try {
        await submitAnswer(null);
      } catch (e: unknown) {
        setError((e as Error)?.message ?? "Failed to submit answer.");
      }
    }

    if (index >= TOTAL_QUESTIONS - 1) {
      // HOF Submission
      submitBattleResult({
        roomCode,
        answers: sessionAnswers
      }).catch(console.error);

      const supabase = getSupabaseClient();
      const currentPlayers = playersRef.current;
      // Get player position directly from DB instead of relying on local state 
      const { data: myPlayerRow } = await supabase 
        .from("room_players") 
        .select("id, user_id, joined_at") 
        .eq("room_id", room.id) 
        .eq("user_id", playerId) 
        .single(); 
      
      if (!myPlayerRow) { console.error("Player row not found"); return; } 
      
      const { data: allPlayers } = await supabase 
        .from("room_players") 
        .select("user_id, joined_at") 
        .eq("room_id", room.id) 
        .order("joined_at", { ascending: true }); 
      
      const myIdx = (allPlayers || []).findIndex(p => p.user_id === playerId) + 1; 
      if (myIdx <= 0) { console.error("Player index not found"); return; } 
      const playerKey = `player${myIdx}`;
      
      const { data: answers } = await supabase
        .from("battle_answers")
        .select("is_correct")
        .eq("room_code", room.room_code)
        .eq("user_id", playerId);
      
      const finalScore = answers?.filter(a => a.is_correct).length ?? 0;
      const finishedAt = Date.now();
      const timeTaken = playerStartedAt ? Math.round((finishedAt - playerStartedAt) / 1000) : 120;

      const updateData: Record<string, boolean | number> = {};
      updateData[`${playerKey}_finished`] = true;
      updateData[`${playerKey}_score`] = finalScore;
      updateData[`${playerKey}_time_seconds`] = timeTaken;

      let allFinished = false;
      try {
        const { error: finErr } = await supabase
          .from("battle_rooms")
          .update(updateData)
          .eq("room_code", room.room_code);
        if (finErr) throw finErr;

        const { data: updatedRoom } = await supabase
          .from("battle_rooms")
          .select("*")
          .eq("room_code", room.room_code)
          .single();

        if (updatedRoom) {
          allFinished = true;
          for (let i = 1; i <= currentPlayers.length; i++) {
            if (!updatedRoom[`player${i}_finished`]) {
              allFinished = false;
              break;
            }
          }

          if (allFinished) {
            await supabase
              .from("battle_rooms")
              .update({ status: "finished", ends_at: new Date().toISOString() })
              .eq("room_code", room.room_code);
          }
        }
      } catch (e: unknown) {
        setError((e as Error)?.message ?? "Failed to finish game.");
      }
      // Only redirect when ALL players have finished or timer expired 
      if (allFinished) { 
        router.replace(`/battle/${roomCode}/results`); 
      } else { 
        // Wait for opponent - show waiting screen (room status will trigger redirect) 
      } 
      return;
    }

    setIndex((v) => v + 1);
    lastActionTime.current = Date.now();
    setAnswered(false);
    setSelectedIndex(null);
    setTimedOut(false);
  }, [room, playerId, answered, index, playerStartedAt, submitAnswer, router, roomCode, sessionAnswers]);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      const supabase = getSupabaseClient();
      const { data: roomRow, error: roomErr } = await supabase
        .from("battle_rooms")
        .select("id, room_code, status, subject, current_question, player1_finished, player2_finished, player3_finished, player4_finished, player1_time_seconds, player2_time_seconds, player3_time_seconds, player4_time_seconds, player1_score, player2_score, player3_score, player4_score, started_at, ends_at")
        .eq("room_code", roomCode)
        .single();
      if (roomErr) throw roomErr;
      if (cancelled) return;

      if (roomRow.status !== "active") {
        router.replace(`/battle/${roomCode}`);
        return;
      }

      setRoom(roomRow);
      // Fetch questions from Supabase database (all exam types for this subject) 
      const subjectSlug = roomRow.subject; 
      const { data: dbQuestions, error: qErr } = await supabase 
        .from("questions") 
        .select("id, question, option_a, option_b, option_c, option_d, correct_answer, explanation, subject, exam_type") 
        .eq("subject", subjectSlug) 
        .limit(500); 

      let questionPool: Question[] = []; 

      if (dbQuestions && dbQuestions.length >= TOTAL_QUESTIONS) { 
        // Use database questions 
        questionPool = dbQuestions.map((q: any) => { 
          const opts: string[] = [q.option_a, q.option_b, q.option_c, q.option_d].filter(Boolean); 
          const letterMap: Record<string, number> = { A: 0, B: 1, C: 2, D: 3 }; 
          const correctIdx = letterMap[q.correct_answer?.toUpperCase()] ?? 0; 
          return { 
            id: q.id, 
            question: q.question, 
            options: opts as [string, string, string, string], 
            correctIndex: (correctIdx >= 0 ? correctIdx : 0) as 0 | 1 | 2 | 3, 
            explanation: q.explanation || '', 
          }; 
        }); 
      } else { 
        // Fallback to local questions 
        const localList = getQuestionsForSubject(subjectSlug, false); 
        if (!localList || localList.length < TOTAL_QUESTIONS) { 
          throw new Error("Question bank missing for this subject."); 
        } 
        questionPool = localList; 
      } 

      // Seeded shuffle using room_code so both players get same questions 
      const seedStr = roomRow.room_code; 
      let seedNum = 0; 
      for (let i = 0; i < seedStr.length; i++) { 
        seedNum = (seedNum * 31 + seedStr.charCodeAt(i)) >>> 0; 
      } 
      const rand = () => { 
        seedNum += 0x6D2B79F5; 
        let t = seedNum; 
        t = Math.imul(t ^ (t >>> 15), t | 1); 
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61); 
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296; 
      }; 
      const seededPool = [...questionPool]; 
      for (let i = seededPool.length - 1; i > 0; i--) { 
        const j = Math.floor(rand() * (i + 1)); 
        [seededPool[i], seededPool[j]] = [seededPool[j], seededPool[i]]; 
      } 
      setQuestions(seededPool.slice(0, TOTAL_QUESTIONS)); 

      const { data: playerRows, error: playersErr } = await supabase
        .from("room_players")
        .select("id, room_id, player_name, score, finished, joined_at, user_id")
        .eq("room_id", roomRow.id)
        .order("joined_at", { ascending: true });
      if (playersErr) throw playersErr;
      if (cancelled) return;
      setPlayers((playerRows ?? []) as PlayerRow[]);
      setPlayerStartedAt(Date.now());
    };

    load().catch((e: unknown) => {
      setError((e as Error)?.message ?? "Failed to load battle.");
    });

    return () => {
      cancelled = true;
    };
  }, [roomCode, router]);

  useEffect(() => {
    if (!room?.id) return;
    const supabase = getSupabaseClient();

    const playersChannel = supabase
      .channel(`room_players_play:${room.id}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "room_players",
          filter: `room_id=eq.${room.id}`,
        },
        async () => {
          const { data } = await supabase
            .from("room_players")
            .select("id, room_id, player_name, score, finished, joined_at, user_id")
            .eq("room_id", room.id)
            .order("joined_at", { ascending: true });
          setPlayers((data ?? []) as PlayerRow[]);
        }
      )
      .subscribe();

    const roomChannel = supabase
      .channel(`battle_rooms_play:${room.id}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "battle_rooms", filter: `id=eq.${room.id}` },
        (payload) => {
          const newRoomData = payload.new as any;
          setRoom((prev) => {
            if (!prev) return newRoomData;
            return { ...prev, ...newRoomData };
          });
          if (newRoomData?.status === 'finished' || newRoomData?.ends_at) { 
            router.replace(`/battle/${roomCode}/results`); 
          } 
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(playersChannel);
      supabase.removeChannel(roomChannel);
    };
  }, [room?.id, roomCode, router]);

  const calculateTimeLeft = useCallback(() => { 
    if (!playerStartedAt) return; 
    
    // Use local playerStartedAt as the reference — more reliable than DB started_at 
    const elapsed = (Date.now() - playerStartedAt) / 1000; 
    const remaining = Math.max(0, TIMER_SECONDS - elapsed); 
    setGlobalTimeLeft(Math.round(remaining)); 
    
    if (remaining <= 0 && index > 0) { 
      // Only force finish if player has at least started answering 
      setTimedOut(true); 
      handleForceFinish(); 
    } 
  }, [playerStartedAt, handleForceFinish, index]); 

  useEffect(() => {
    const timerId = setInterval(calculateTimeLeft, 200);

    return () => clearInterval(timerId);
  }, [calculateTimeLeft]);

  useEffect(() => { 
    setAnswered(false); 
    setSelectedIndex(null); 
    setTimedOut(false); 
  }, [index]); 



  const bothPlayers = players.slice(0, 2);
  const meLabel = myPlayer ? " (You)" : "";

  if (!room || questions.length === 0) {
    return (
      <div className="min-h-screen bg-[#0f0f1a] text-zinc-100 px-4 py-10">
        <div className="mx-auto max-w-lg">
          <p className="text-sm text-zinc-400">Loading battle…</p>
          {error && (
            <div className="mt-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200">
              {error}
            </div>
          )}
          <div className="mt-6">
            <Link
              href={`/battle/${roomCode}`}
              className="text-xs font-medium text-zinc-400 transition hover:text-[#7c3aed]"
            >
              ← Back to room
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (myPlayer?.finished && room.status === "active" && !room.ends_at) {
    return (
      <div className="min-h-screen bg-[#0f0f1a] text-zinc-100 px-4 py-10">
        <div className="mx-auto max-w-lg text-center">
          <p className="text-3xl">✅</p>
          <h2 className="mt-4 text-xl font-bold text-white">You finished!</h2>
          <p className="mt-2 text-zinc-400">Waiting for opponent... ⏳</p>
          <p className={`mt-4 text-6xl font-extrabold tabular-nums 
            ${globalTimeLeft <= 15 ? "text-red-500 animate-pulse" : globalTimeLeft <= 30 ? "text-orange-500" : "text-white"}`}
          >
            {Math.ceil(globalTimeLeft)}
          </p>
          <p className="text-zinc-500">seconds remaining</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#0f0f1a] text-zinc-100">
      <div className="sticky top-0 z-10 border-b border-white/10 bg-[#0f0f1a]/95 backdrop-blur-md">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 px-4 py-3">
          <Link
            href={`/battle/${roomCode}`}
            className="text-xs font-medium text-zinc-400 transition hover:text-[#7c3aed]"
          >
            ← Room
          </Link>
          <div className="min-w-0 text-center">
            <p className="truncate text-sm font-semibold text-white">
              <span aria-hidden>{subjectEmoji}</span>
              {subjectTitle}
            </p>
            <p className="text-[11px] text-zinc-500 font-mono">
              {room.room_code}
            </p>
          </div>
          <span className="text-xs tabular-nums text-[#f59e0b]">
            {index + 1}/{TOTAL_QUESTIONS}
          </span>
        </div>
        <div className="h-1 w-full bg-white/5">
          <div
            className="h-full bg-[#7c3aed] transition-[width] duration-300 ease-out"
            style={{ width: `${headerProgress}%` }}
          />
        </div>
        <div className="px-4 pb-3 pt-2">
          <div className="mx-auto flex max-w-3xl items-center justify-between text-xs text-zinc-500">
            <span>Time left</span>
            <span className={`tabular-nums ${globalTimeLeft <= 15 ? "text-red-500 animate-pulse" : globalTimeLeft <= 30 ? "text-orange-500" : "text-white"}`}>
              {Math.ceil(globalTimeLeft)}s
            </span>
          </div>
          <div className="mx-auto mt-1.5 h-2 max-w-3xl overflow-hidden rounded-full bg-white/10">
            <div
              className="h-full rounded-full bg-gradient-to-r from-[#7c3aed] to-[#f59e0b] transition-[width] duration-75 ease-linear"
              style={{ width: `${barPct}%` }}
            />
          </div>
        </div>
      </div>

      <div className="mx-auto grid max-w-3xl grid-cols-1 gap-6 px-4 py-6 pb-28 lg:grid-cols-[1fr_280px]">
        <main>
          <p className="text-xs font-semibold uppercase tracking-[0.25em] text-[#7c3aed]">
            Battle question
          </p>
          <h2 className="mt-2 text-lg font-semibold leading-snug text-white sm:text-xl">
            {q.question}
          </h2>

          <ul className="mt-6 space-y-3">
            {q.options.map((opt, i) => {
              const isCorrect = i === q.correctIndex;
              const isSelected = selectedIndex === i;
              let ring =
                "border-white/10 bg-[#161627] hover:border-[#7c3aed]/40 hover:bg-[#1c1c30]";
              if (answered) {
                if (isCorrect) {
                  ring =
                    "border-emerald-500/60 bg-emerald-500/15 ring-1 ring-emerald-500/40";
                } else if (isSelected && !isCorrect) {
                  ring =
                    "border-red-500/60 bg-red-500/15 ring-1 ring-red-500/40";
                } else {
                  ring = "border-white/5 bg-[#12121f] opacity-60";
                }
              }
              return (
                <li key={i}>
                  <button
                    type="button"
                    disabled={answered}
                    onClick={() => pickOption(i)}
                    className={`flex w-full items-start gap-3 rounded-xl border px-4 py-3.5 text-left text-sm transition ${ring}`}
                  >
                    <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-black/30 text-xs font-bold text-[#f59e0b]">
                      {String.fromCharCode(65 + i)}
                    </span>
                    <span className="text-zinc-200">{opt}</span>
                  </button>
                </li>
              );
            })}
          </ul>

          {answered && (
            <div className="mt-6 rounded-xl border border-[#7c3aed]/25 bg-[#7c3aed]/10 p-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-[#f59e0b]">
                Explanation
              </p>
              <p className="mt-2 text-sm leading-relaxed text-zinc-300">
                {q.explanation}
              </p>
              {timedOut && (
                <p className="mt-2 text-xs text-amber-200/80">
                  Time ran out — the correct answer is highlighted above.
                </p>
              )}
              {error && (
                <p className="mt-2 text-xs text-red-200/90">{error}</p>
              )}
            </div>
          )}

          {answered && ( 
             <button 
               onClick={goNext} 
               className="mt-6 w-full rounded-2xl bg-[#7c3aed] py-4 text-sm font-black uppercase tracking-widest text-white shadow-lg transition hover:bg-[#6d28d9]" 
             > 
               {index >= TOTAL_QUESTIONS - 1 ? "Finish Battle" : "Next Question →"} 
             </button> 
           )} 
        </main>

        <aside className="rounded-2xl border border-white/10 bg-[#161627]/70 p-5">
          <h3 className="text-sm font-semibold uppercase tracking-wide text-[#f59e0b]/90">
            Live scores
          </h3>
          <p className="mt-2 text-xs text-zinc-500">
            {playerName ? (
              <>
                Playing as{" "}
                <span className="font-semibold text-white">{playerName}</span>
              </>
            ) : (
              "Playing…"
            )}
          </p>
          <ul className="mt-4 space-y-2">
            {bothPlayers.map((p) => (
              <li
                key={p.id}
                className="flex items-center justify-between rounded-xl border border-white/10 bg-[#0f0f1a]/60 px-4 py-3"
              >
                <span className="text-sm font-semibold text-white">
                  {p.player_name}
                  {p.id === playerId ? meLabel : ""}
                </span>
                <span className="font-mono text-sm font-bold text-[#f59e0b] tabular-nums">
                  {p.score}
                </span>
              </li>
            ))}
            {players.length < 2 && (
              <li className="rounded-xl border border-white/10 bg-[#0f0f1a]/60 px-4 py-3 text-sm text-zinc-400">
                Waiting for opponent…
              </li>
            )}
          </ul>
        </aside>
      </div>

    </div>
  );
}
