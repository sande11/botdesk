-- ============================================================
-- BotDesk — self-hosted models (Ollama)
-- ============================================================
-- Knowledge bases can embed with a model that Ollama serves on the same
-- server (OLLAMA_BASE_URL), so search works without OpenAI or Voyage keys.
-- Bots need no change here: a bot's model is stored as JSON.

-- Replace the embedding_provider check, whatever Postgres named it.
do $$
declare
  c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.knowledge_bases'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%embedding_provider%'
  loop
    execute format('alter table public.knowledge_bases drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.knowledge_bases add constraint knowledge_bases_embedding_provider_check
  check (embedding_provider in ('openai', 'voyage', 'ollama', 'mock'));
