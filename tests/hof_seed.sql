-- tests/hof_seed.sql
-- WARNING: This script generates test data for the Hall of Fame system.
-- It uses DO blocks to perform lookups and conditional inserts to avoid foreign key conflicts.
-- IMPORTANT: You MUST have at least two existing users in `auth.users` for this script to work.

DO $$
DECLARE
    v_user_a UUID;
    v_user_b UUID;
    v_comp_id UUID;
    v_room_code TEXT := 'TEST01';
BEGIN
    -- 1. Find two test users from auth.users (who are also in profiles)
    SELECT id INTO v_user_a FROM profiles WHERE role = 'player' AND is_excluded = false LIMIT 1;
    SELECT id INTO v_user_b FROM profiles WHERE role = 'player' AND is_excluded = false AND id != v_user_a LIMIT 1;

    IF v_user_a IS NULL OR v_user_b IS NULL THEN
        RAISE NOTICE 'Skipping seed: At least two players are required in the profiles table.';
        RETURN;
    END IF;

    -- 2. Find the December 2026 competition
    SELECT id INTO v_comp_id FROM hof_competitions WHERE month = '2026-12-01' LIMIT 1;
    IF v_comp_id IS NULL THEN
        RAISE NOTICE 'Skipping seed: December 2026 competition not found.';
        RETURN;
    END IF;

    -- 3. Seed Attendance (Dec 1st to 5th)
    INSERT INTO hof_daily_attendance (user_id, lagos_date)
    SELECT v_user_a, '2026-12-0' || i FROM generate_series(1, 5) i
    ON CONFLICT DO NOTHING;
    
    INSERT INTO hof_daily_attendance (user_id, lagos_date)
    SELECT v_user_b, '2026-12-0' || i FROM generate_series(1, 3) i
    ON CONFLICT DO NOTHING;

    -- 4. Seed Question Attempts (Practice)
    INSERT INTO hof_question_attempts (user_id, source, session_id, question_id, subject, selected, is_correct, attempted_at)
    SELECT 
        v_user_a, 
        'practice', 
        'sess_p1', 
        (SELECT id FROM questions LIMIT 1), 
        'maths', 
        'A', 
        true, 
        '2026-12-01 10:00:00'
    FROM generate_series(1, 15)
    ON CONFLICT DO NOTHING;

    -- 5. Seed Valid Battle
    INSERT INTO hof_valid_battles (room_code, player_a, player_b, winner_id, completed_at)
    VALUES (v_room_code, v_user_a, v_user_b, v_user_a, '2026-12-02 14:00:00')
    ON CONFLICT (room_code) DO NOTHING;

    -- 6. Seed Battle Attempts
    INSERT INTO hof_question_attempts (user_id, source, session_id, question_id, subject, selected, is_correct, attempted_at)
    SELECT 
        v_user_a, 
        'battle', 
        v_room_code, 
        (SELECT id FROM questions OFFSET i LIMIT 1), 
        'maths', 
        'B', 
        i % 2 = 0, 
        '2026-12-02 14:05:00'
    FROM generate_series(0, 9) i
    ON CONFLICT DO NOTHING;

    RAISE NOTICE 'Seed completed for User A: % and User B: %', v_user_a, v_user_b;
END $$;
