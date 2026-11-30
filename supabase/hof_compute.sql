CREATE OR REPLACE FUNCTION hof_compute(p_competition UUID, p_as_of DATE DEFAULT NULL)
RETURNS void AS $$
DECLARE
    v_comp_month DATE;
    v_comp_status TEXT;
    v_config JSONB;
    v_as_of DATE;
    v_month_start TIMESTAMP;
    v_month_end TIMESTAMP;
    v_days_in_month INT;
    v_elapsed_days INT;
BEGIN
    -- 1. Fetch competition details
    SELECT month, status, config INTO v_comp_month, v_comp_status, v_config
    FROM hof_competitions
    WHERE id = p_competition;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Competition not found';
    END IF;

    -- 2. Check publication status and correction flag
    IF v_comp_status = 'published' AND current_setting('app.hof_correction', true) IS DISTINCT FROM 'on' THEN
        RAISE EXCEPTION 'Cannot re-compute a published competition without app.hof_correction = on';
    END IF;

    -- 3. Set reference dates (Lagos timezone)
    v_month_start := (v_comp_month AT TIME ZONE 'Africa/Lagos');
    v_month_end := (v_comp_month + INTERVAL '1 month' - INTERVAL '1 day') AT TIME ZONE 'Africa/Lagos' + INTERVAL '23 hours 59 minutes 59 seconds';
    v_days_in_month := EXTRACT(DAY FROM (v_comp_month + INTERVAL '1 month' - INTERVAL '1 day'));
    
    v_as_of := COALESCE(p_as_of, (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Lagos')::date);
    
    -- Elapsed days E: capped at end of month
    v_elapsed_days := LEAST(
        v_days_in_month,
        EXTRACT(DAY FROM (LEAST(v_as_of, (v_comp_month + INTERVAL '1 month' - INTERVAL '1 day')) - v_comp_month))::int + 1
    );

    -- 4. Main scoring logic
    WITH 
    eligible_students AS (
        SELECT id, created_at, (created_at AT TIME ZONE 'Africa/Lagos')::date as created_date_lagos
        FROM profiles
        WHERE role = 'player' AND is_excluded = false
    ),
    
    -- VALID PRACTICE SESSIONS
    valid_practice_sessions AS (
        SELECT 
            user_id,
            session_id,
            (MAX(attempted_at) AT TIME ZONE 'Africa/Lagos')::date as lagos_date,
            subject,
            COUNT(*) as attempt_count
        FROM hof_question_attempts
        WHERE source = 'practice'
          AND attempted_at >= v_month_start AND attempted_at <= v_month_end
        GROUP BY user_id, session_id, subject
        HAVING COUNT(*) >= (v_config->>'min_session_attempts')::int
    ),
    
    -- BATTLES
    student_battles AS (
        SELECT 
            b.room_code,
            s.id as user_id,
            CASE WHEN b.player_a = s.id THEN b.player_b ELSE b.player_a END as opponent_id,
            b.winner_id,
            (b.completed_at AT TIME ZONE 'Africa/Lagos')::date as lagos_date,
            ROW_NUMBER() OVER(PARTITION BY s.id, CASE WHEN b.player_a = s.id THEN b.player_b ELSE b.player_a END ORDER BY b.completed_at) as battle_rank
        FROM hof_valid_battles b
        JOIN eligible_students s ON s.id IN (b.player_a, b.player_b)
        WHERE b.completed_at >= v_month_start AND b.completed_at <= v_month_end
    ),
    
    capped_battles AS (
        SELECT * FROM student_battles
        WHERE battle_rank <= (v_config->>'max_battles_per_opponent')::int
    ),
    
    -- PER-DAY CHECKS
    daily_stats AS (
        SELECT 
            s.id as user_id,
            d.day::date as lagos_date,
            EXISTS(SELECT 1 FROM hof_daily_attendance a WHERE a.user_id = s.id AND a.lagos_date = d.day::date) as attended,
            (SELECT COUNT(*) FROM hof_valid_battles b WHERE s.id IN (b.player_a, b.player_b) AND (b.completed_at AT TIME ZONE 'Africa/Lagos')::date = d.day::date) as battle_count,
            (SELECT COUNT(DISTINCT subject) FROM valid_practice_sessions p WHERE p.user_id = s.id AND p.lagos_date = d.day::date) as practice_subject_count
        FROM eligible_students s
        CROSS JOIN generate_series(v_comp_month, LEAST(v_as_of, (v_comp_month + INTERVAL '1 month' - INTERVAL '1 day')), '1 day') d(day)
        WHERE d.day::date >= s.created_date_lagos
    ),
    
    daily_requirement_summary AS (
        SELECT 
            user_id,
            COUNT(*) as total_days_tracked,
            COUNT(*) FILTER (WHERE NOT (
                attended AND 
                battle_count >= (v_config->>'min_daily_battles')::int AND 
                practice_subject_count >= (v_config->>'min_daily_practice_subjects')::int
            )) as failed_days,
            COUNT(*) FILTER (WHERE attended) as attended_days,
            (v_config->>'grace_days')::int as grace_days
        FROM daily_stats
        GROUP BY user_id
    ),
    
    -- ACCURACY (CTE per subject)
    subject_accuracy AS (
        SELECT 
            user_id,
            subject,
            COUNT(*) as attempted,
            COUNT(*) FILTER (WHERE is_correct) as correct
        FROM hof_question_attempts
        WHERE attempted_at >= v_month_start AND attempted_at <= v_month_end
        GROUP BY user_id, subject
    ),

    monthly_accuracy AS (
        SELECT 
            user_id,
            SUM(attempted) as attempted,
            SUM(correct) as correct,
            COUNT(DISTINCT subject) as distinct_subjects,
            jsonb_object_agg(subject, ROUND(correct::numeric / NULLIF(attempted, 0) * 100, 2)) as subject_accuracies
        FROM subject_accuracy
        GROUP BY user_id
    ),
    
    -- QUALIFYING ACTIVE DAYS FOR IMPROVEMENT
    qualifying_days AS (
        SELECT 
            user_id,
            lagos_date,
            ROW_NUMBER() OVER(PARTITION BY user_id ORDER BY lagos_date ASC) as active_day_rank_asc,
            ROW_NUMBER() OVER(PARTITION BY user_id ORDER BY lagos_date DESC) as active_day_rank_desc
        FROM daily_stats
        WHERE attended AND (battle_count > 0 OR practice_subject_count > 0)
    ),
    
    improvement_windows AS (
        SELECT 
            q.user_id,
            -- Baseline Window
            (
                SELECT (COUNT(*) FILTER (WHERE is_correct))::numeric / NULLIF(COUNT(*), 0)
                FROM hof_question_attempts a
                WHERE a.user_id = q.user_id
                  AND (a.attempted_at AT TIME ZONE 'Africa/Lagos')::date IN (SELECT lagos_date FROM qualifying_days q2 WHERE q2.user_id = q.user_id AND q2.active_day_rank_asc <= (v_config->>'window_days')::int)
            ) as baseline_accuracy,
            (
                SELECT (COUNT(*) FILTER (WHERE winner_id = q.user_id))::numeric / NULLIF(COUNT(*), 0)
                FROM hof_valid_battles b
                WHERE q.user_id IN (b.player_a, b.player_b)
                  AND (b.completed_at AT TIME ZONE 'Africa/Lagos')::date IN (SELECT lagos_date FROM qualifying_days q2 WHERE q2.user_id = q.user_id AND q2.active_day_rank_asc <= (v_config->>'window_days')::int)
            ) as baseline_win_rate,
            -- Final Window
            (
                SELECT (COUNT(*) FILTER (WHERE is_correct))::numeric / NULLIF(COUNT(*), 0)
                FROM hof_question_attempts a
                WHERE a.user_id = q.user_id
                  AND (a.attempted_at AT TIME ZONE 'Africa/Lagos')::date IN (SELECT lagos_date FROM qualifying_days q2 WHERE q2.user_id = q.user_id AND q2.active_day_rank_desc <= (v_config->>'window_days')::int)
            ) as final_accuracy,
            (
                SELECT (COUNT(*) FILTER (WHERE winner_id = q.user_id))::numeric / NULLIF(COUNT(*), 0)
                FROM hof_valid_battles b
                WHERE q.user_id IN (b.player_a, b.player_b)
                  AND (b.completed_at AT TIME ZONE 'Africa/Lagos')::date IN (SELECT lagos_date FROM qualifying_days q2 WHERE q2.user_id = q.user_id AND q2.active_day_rank_desc <= (v_config->>'window_days')::int)
            ) as final_win_rate,
            -- Stats for verification
            (SELECT COUNT(*) FROM qualifying_days q2 WHERE q2.user_id = q.user_id) as total_active_days,
            (
                SELECT COUNT(*) FROM hof_question_attempts a
                WHERE a.user_id = q.user_id
                  AND (a.attempted_at AT TIME ZONE 'Africa/Lagos')::date IN (SELECT lagos_date FROM qualifying_days q2 WHERE q2.user_id = q.user_id AND q2.active_day_rank_asc <= (v_config->>'window_days')::int)
            ) as baseline_attempts,
            (
                SELECT COUNT(*) FROM hof_valid_battles b
                WHERE q.user_id IN (b.player_a, b.player_b)
                  AND (b.completed_at AT TIME ZONE 'Africa/Lagos')::date IN (SELECT lagos_date FROM qualifying_days q2 WHERE q2.user_id = q.user_id AND q2.active_day_rank_asc <= (v_config->>'window_days')::int)
            ) as baseline_battles,
            (
                SELECT COUNT(*) FROM hof_question_attempts a
                WHERE a.user_id = q.user_id
                  AND (a.attempted_at AT TIME ZONE 'Africa/Lagos')::date IN (SELECT lagos_date FROM qualifying_days q2 WHERE q2.user_id = q.user_id AND q2.active_day_rank_desc <= (v_config->>'window_days')::int)
            ) as final_attempts,
            (
                SELECT COUNT(*) FROM hof_valid_battles b
                WHERE q.user_id IN (b.player_a, b.player_b)
                  AND (b.completed_at AT TIME ZONE 'Africa/Lagos')::date IN (SELECT lagos_date FROM qualifying_days q2 WHERE q2.user_id = q.user_id AND q2.active_day_rank_desc <= (v_config->>'window_days')::int)
            ) as final_battles
        FROM qualifying_days q
        GROUP BY q.user_id
    ),
    
    student_scores AS (
        SELECT 
            s.id as user_id,
            -- BATTLE SCORE
            COALESCE(
                (v_config->'weights'->>'battle')::numeric * 
                (COUNT(cb.room_code) FILTER (WHERE cb.winner_id = s.id))::numeric / 
                NULLIF(COUNT(cb.room_code), 0),
            0) as battle_pts,
            COUNT(cb.room_code) FILTER (WHERE cb.winner_id = s.id) as battle_wins,
            COUNT(cb.room_code) as battle_count,
            COUNT(DISTINCT cb.opponent_id) as unique_opponents,
            
            -- ACCURACY SCORE
            COALESCE((v_config->'weights'->>'accuracy')::numeric * ma.correct::numeric / NULLIF(ma.attempted, 0), 0) as accuracy_pts,
            ma.attempted,
            ma.correct,
            ma.subject_accuracies,
            
            -- CONSISTENCY SCORE
            drs.attended_days as L,
            GREATEST(0, (v_elapsed_days - drs.attended_days) - LEAST(drs.grace_days, drs.failed_days)) as M,
            v_elapsed_days - LEAST(drs.grace_days, drs.failed_days) as D_eff,
            (drs.attended_days * (v_config->>'attendance_credit')::numeric - GREATEST(0, (v_elapsed_days - drs.attended_days) - LEAST(drs.grace_days, drs.failed_days)) * (v_config->>'missed_penalty')::numeric) as net,
            drs.attended_days,
            drs.failed_days,
            drs.grace_days,
            
            -- IMPROVEMENT STATS
            iw.total_active_days as qualifying_active_days,
            iw.baseline_accuracy,
            iw.final_accuracy,
            iw.baseline_win_rate,
            iw.final_win_rate,
            iw.baseline_attempts,
            iw.baseline_battles,
            iw.final_attempts,
            iw.final_battles
            
        FROM eligible_students s
        LEFT JOIN capped_battles cb ON cb.user_id = s.id
        LEFT JOIN monthly_accuracy ma ON ma.user_id = s.id
        LEFT JOIN daily_requirement_summary drs ON drs.user_id = s.id
        LEFT JOIN improvement_windows iw ON iw.user_id = s.id
        GROUP BY s.id, s.created_at, ma.attempted, ma.correct, ma.subject_accuracies, drs.attended_days, drs.failed_days, drs.grace_days, v_config, v_elapsed_days, iw.total_active_days, iw.baseline_accuracy, iw.final_accuracy, iw.baseline_attempts, iw.baseline_battles, iw.final_attempts, iw.final_battles, iw.baseline_win_rate, iw.final_win_rate
    ),

    consistency_calc AS (
        SELECT 
            *,
            CASE 
                WHEN D_eff <= 0 THEN 0
                ELSE LEAST((v_config->'weights'->>'consistency')::numeric, (v_config->'weights'->>'consistency')::numeric * GREATEST(0, net) / D_eff)
            END as consistency_pts
        FROM student_scores
    ),
    
    improvement_calc AS (
        SELECT 
            *,
            CASE 
                WHEN qualifying_active_days >= GREATEST(2 * (v_config->>'window_days')::int, (v_config->>'min_active_days_improved')::int)
                 AND baseline_attempts >= (v_config->>'min_window_attempts')::int
                 AND baseline_battles >= (v_config->>'min_window_battles')::int
                 AND final_attempts >= (v_config->>'min_window_attempts')::int
                 AND final_battles >= (v_config->>'min_window_battles')::int
                THEN 
                    ( (40 * final_win_rate * 100 + 30 * final_accuracy * 100) / 70 ) - ( (40 * baseline_win_rate * 100 + 30 * baseline_accuracy * 100) / 70 )
                ELSE NULL
            END as improvement_delta
        FROM consistency_calc
    ),

    improvement_pts_calc AS (
        SELECT 
            *,
            CASE 
                WHEN improvement_delta IS NULL OR improvement_delta <= 0 THEN 0
                WHEN improvement_delta >= 20 THEN 15
                WHEN improvement_delta >= 15 THEN 12
                WHEN improvement_delta >= 10 THEN 9
                WHEN improvement_delta >= 5 THEN 6
                WHEN improvement_delta >= 1 THEN 3
                ELSE 0
            END as improvement_pts
        FROM improvement_calc
    ),
    
    total_scores AS (
        SELECT 
            *,
            LEAST(100, battle_pts + accuracy_pts + consistency_pts + improvement_pts) as total
        FROM improvement_pts_calc
    ),
    
    subject_session_counts AS (
        SELECT 
            user_id,
            subject,
            COUNT(DISTINCT session_id) as session_count
        FROM valid_practice_sessions
        GROUP BY user_id, subject
    ),
    
    eligible_subject_counts AS (
        SELECT 
            user_id,
            COUNT(*) as qualified_subject_count
        FROM subject_session_counts
        WHERE session_count >= (v_config->>'min_sessions_per_subject')::int
        GROUP BY user_id
    ),
    
    eligibility_check AS (
        SELECT 
            ts.*,
            (
                s.created_at < v_month_start AND
                ts.failed_days <= ts.grace_days AND
                ts.battle_count >= (v_config->>'min_monthly_battles')::int AND
                ts.unique_opponents >= (v_config->>'min_unique_opponents')::int AND
                ts.attempted >= (v_config->>'min_valid_attempts')::int AND
                COALESCE(esc.qualified_subject_count, 0) >= (v_config->>'min_monthly_subjects')::int AND
                NOT EXISTS (SELECT 1 FROM hof_flags f WHERE f.user_id = ts.user_id AND f.status = 'confirmed')
            ) as eligible_best,
            (
                ts.improvement_delta > 0 AND
                ts.qualifying_active_days >= GREATEST(2 * (v_config->>'window_days')::int, (v_config->>'min_active_days_improved')::int) AND
                ts.baseline_attempts >= (v_config->>'min_window_attempts')::int AND
                ts.baseline_battles >= (v_config->>'min_window_battles')::int AND
                ts.final_attempts >= (v_config->>'min_window_attempts')::int AND
                ts.final_battles >= (v_config->>'min_window_battles')::int AND
                NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = ts.user_id AND p.is_excluded = true) AND
                NOT EXISTS (SELECT 1 FROM hof_flags f WHERE f.user_id = ts.user_id AND f.status = 'confirmed')
            ) as eligible_improved
        FROM total_scores ts
        JOIN eligible_students s ON s.id = ts.user_id
        LEFT JOIN eligible_subject_counts esc ON esc.user_id = ts.user_id
    ),
    
    ranked_scores AS (
        SELECT 
            *,
            ROW_NUMBER() OVER(
                ORDER BY 
                    total DESC, 
                    (battle_wins::numeric / NULLIF(battle_count, 0)) DESC NULLS LAST,
                    (correct::numeric / NULLIF(attempted, 0)) DESC NULLS LAST,
                    battle_wins DESC,
                    improvement_pts DESC,
                    qualifying_active_days DESC,
                    unique_opponents DESC
            ) as new_rank
        FROM eligibility_check
        WHERE total > 0 OR qualifying_active_days > 0
    )
    
    INSERT INTO hof_scores (
        competition_id, 
        user_id, 
        battle_pts,
        accuracy_pts,
        consistency_pts,
        improvement_pts,
        total, 
        rank, 
        prev_rank, 
        eligible_best,
        eligible_improved,
        improvement_delta,
        breakdown, 
        computed_at
    )
    SELECT 
        p_competition,
        rs.user_id,
        rs.battle_pts,
        rs.accuracy_pts,
        rs.consistency_pts,
        rs.improvement_pts,
        rs.total,
        rs.new_rank,
        hs.rank,
        rs.eligible_best,
        rs.eligible_improved,
        rs.improvement_delta,
        jsonb_build_object(
            'battle_wins', rs.battle_wins,
            'battle_count', rs.battle_count,
            'attempted', rs.attempted,
            'correct', rs.correct,
            'unique_opponents', rs.unique_opponents,
            'qualifying_active_days', rs.qualifying_active_days,
            'subject_accuracies', rs.subject_accuracies,
            'net_consistency', rs.net,
            'attended_days', rs.attended_days,
            'failed_days', rs.failed_days,
            'grace_days', rs.grace_days,
            'requirements', jsonb_build_array(
                jsonb_build_object('key', 'registration', 'label', 'Registered before month start', 'required', true, 'actual', (SELECT created_at FROM profiles p2 WHERE p2.id = rs.user_id) < v_month_start, 'passed', (SELECT created_at FROM profiles p2 WHERE p2.id = rs.user_id) < v_month_start),
                jsonb_build_object('key', 'daily_reqs', 'label', 'Passes daily requirements', 'required', true, 'actual', rs.failed_days, 'passed', rs.failed_days <= rs.grace_days),
                jsonb_build_object('key', 'min_battles', 'label', 'Minimum monthly battles', 'required', (v_config->>'min_monthly_battles')::int, 'actual', rs.battle_count, 'passed', rs.battle_count >= (v_config->>'min_monthly_battles')::int),
                jsonb_build_object('key', 'unique_opponents', 'label', 'Minimum unique opponents', 'required', (v_config->>'min_unique_opponents')::int, 'actual', rs.unique_opponents, 'passed', rs.unique_opponents >= (v_config->>'min_unique_opponents')::int),
                jsonb_build_object('key', 'min_attempts', 'label', 'Minimum valid attempts', 'required', (v_config->>'min_valid_attempts')::int, 'actual', rs.attempted, 'passed', rs.attempted >= (v_config->>'min_valid_attempts')::int),
                jsonb_build_object('key', 'subject_sessions', 'label', 'Minimum subjects with minimum sessions', 'required', (v_config->>'min_monthly_subjects')::int, 'actual', COALESCE((SELECT COUNT(*) FROM subject_session_counts ssc WHERE ssc.user_id = rs.user_id AND ssc.session_count >= (v_config->>'min_sessions_per_subject')::int), 0), 'passed', COALESCE((SELECT COUNT(*) FROM subject_session_counts ssc WHERE ssc.user_id = rs.user_id AND ssc.session_count >= (v_config->>'min_sessions_per_subject')::int), 0) >= (v_config->>'min_monthly_subjects')::int),
                jsonb_build_object('key', 'no_confirmed_flag', 'label', 'No confirmed flags', 'required', true, 'actual', NOT EXISTS (SELECT 1 FROM hof_flags f WHERE f.user_id = rs.user_id AND f.status = 'confirmed'), 'passed', NOT EXISTS (SELECT 1 FROM hof_flags f WHERE f.user_id = rs.user_id AND f.status = 'confirmed'))
            )
        ),
        NOW()
    FROM ranked_scores rs
    LEFT JOIN hof_scores hs ON hs.competition_id = p_competition AND hs.user_id = rs.user_id
    ON CONFLICT (competition_id, user_id) DO UPDATE
    SET 
        prev_rank = old_hs.rank,
        battle_pts = EXCLUDED.battle_pts,
        accuracy_pts = EXCLUDED.accuracy_pts,
        consistency_pts = EXCLUDED.consistency_pts,
        improvement_pts = EXCLUDED.improvement_pts,
        total = EXCLUDED.total,
        rank = EXCLUDED.rank,
        eligible_best = EXCLUDED.eligible_best,
        eligible_improved = EXCLUDED.eligible_improved,
        improvement_delta = EXCLUDED.improvement_delta,
        breakdown = EXCLUDED.breakdown,
        computed_at = EXCLUDED.computed_at
    FROM hof_scores old_hs
    WHERE old_hs.competition_id = EXCLUDED.competition_id AND old_hs.user_id = EXCLUDED.user_id;

    -- 5. Append to rank history if changed
    INSERT INTO hof_rank_history (competition_id, user_id, rank, total, snapshot_at)
    SELECT competition_id, user_id, rank, total, computed_at
    FROM hof_scores
    WHERE competition_id = p_competition
      AND NOT EXISTS (
          SELECT 1 FROM hof_rank_history h
          WHERE h.competition_id = p_competition
            AND h.user_id = hof_scores.user_id
            AND h.rank = hof_scores.rank
            AND h.total = hof_scores.total
      );

END;
$$ LANGUAGE plpgsql;
