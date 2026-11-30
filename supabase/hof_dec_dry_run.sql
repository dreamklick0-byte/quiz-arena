INSERT INTO hof_competitions (month, status, is_dry_run, config, opens_at)
VALUES (
  '2026-12-01',
  'open',
  true,
  '{
    "timezone": "Africa/Lagos",
    "attendance_credit": 1,
    "missed_penalty": 1,
    "grace_days": 3,
    "min_daily_battles": 2,
    "min_monthly_battles": 50,
    "min_unique_opponents": 10,
    "min_daily_practice_subjects": 3,
    "min_monthly_subjects": 5,
    "min_sessions_per_subject": 2,
    "min_valid_attempts": 1000,
    "min_session_attempts": 10,
    "max_battles_per_opponent": 5,
    "min_battle_answers": 5,
    "weights": {
      "battle": 40,
      "accuracy": 30,
      "consistency": 15,
      "improvement": 15
    },
    "improvement_points": [[20, 15], [15, 12], [10, 9], [5, 6], [1, 3]],
    "window_days": 7,
    "min_window_attempts": 200,
    "min_window_battles": 5,
    "min_active_days_improved": 14
  }'::jsonb,
  NOW()
)
ON CONFLICT (month) DO NOTHING;
