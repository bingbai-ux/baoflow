-- AIの使い分け: 使うAIを OpenAI の種類に入れ替える（2026-11-29、Anthropic から変更）。
-- ai_settings（2026-11-23 に追加したばかりの設定1行）の「選べる種類」の決まりを差し替える。ほかのテーブル・データには触らない。
-- 選べる種類の確認は、唯一の書き込み口である save_ai_settings が行う（表の決まりは外す。今後、種類が変わっても表を直さずに済む）。
-- Rollback: update ai_settings set draft_model='claude-sonnet-5-5', catalog_model='claude-opus-5-5'; 以前の save_ai_settings と check を戻す。

alter table public.ai_settings drop constraint if exists ai_settings_draft_model_check;
alter table public.ai_settings drop constraint if exists ai_settings_catalog_model_check;
alter table public.ai_settings alter column draft_model set default 'gpt-6.2-sol';
alter table public.ai_settings alter column catalog_model set default 'gpt-6.2-astra';
update public.ai_settings set draft_model = 'gpt-6.2-sol', catalog_model = 'gpt-6.2-astra', updated_at = now() where id;

create or replace function public.save_ai_settings(p_draft_model text, p_catalog_model text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null or not coalesce(public.is_staff(), false) then raise exception 'この操作は営業・管理者のみ利用できます'; end if;
  if p_draft_model not in ('gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-luna') or p_catalog_model not in ('gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-luna') then raise exception 'AIの種類が正しくありません'; end if;
  update public.ai_settings set draft_model = p_draft_model, catalog_model = p_catalog_model, updated_by = auth.uid(), updated_at = now() where id;
  return jsonb_build_object('success', true);
end $$;
revoke all on function public.save_ai_settings(text, text) from public, anon;
grant execute on function public.save_ai_settings(text, text) to authenticated;
