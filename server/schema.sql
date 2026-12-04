-- A.E.G.I.S. Cloud Managed PostgreSQL Schema (Supabase-compatible with RLS)
-- Apply in Supabase SQL Editor or any PostgreSQL 15+ database.

CREATE TABLE IF NOT EXISTS public.executive_memory (
  id TEXT NOT NULL,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  key_slug TEXT NOT NULL,
  value_text TEXT NOT NULL,
  summary_text TEXT NOT NULL,
  confidence TEXT NOT NULL DEFAULT 'confirmed',
  source TEXT NOT NULL DEFAULT 'cloud',
  tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_exec_memory_user_cat
  ON public.executive_memory (user_id, category, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.audit_logs (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  directive TEXT NOT NULL,
  route_tier TEXT NOT NULL,
  action_resolved TEXT NOT NULL,
  status TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_user_ts
  ON public.audit_logs (user_id, timestamp DESC);

-- Enable Row-Level Security so each authenticated user only accesses their own data
ALTER TABLE public.executive_memory ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users manage own executive_memory" ON public.executive_memory;
CREATE POLICY "Users manage own executive_memory"
  ON public.executive_memory
  FOR ALL
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users read and append own audit_logs" ON public.audit_logs;
CREATE POLICY "Users read and append own audit_logs"
  ON public.audit_logs
  FOR ALL
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);
