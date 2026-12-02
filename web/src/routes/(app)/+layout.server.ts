import type { LayoutServerLoad } from './$types';
import { isSupabaseConfigured } from '$lib/supabase/server';

/** The scan is scheduled daily at 06:00 UTC (GitHub Actions). Only the schedule is shown: whether a run succeeded
 * is not known here, so the menu does not claim one did. */
function scanStatus(now: Date) {
  return { next: now.getUTCHours() >= 6 ? 'tomorrow' : 'today' };
}

export const load: LayoutServerLoad = async ({ locals }) => {
  const user = locals.user;
  const name: string = user?.user_metadata?.full_name ?? user?.user_metadata?.name ?? '';
  const email = user?.email ?? '';
  const live = user && locals.supabase && isSupabaseConfigured() && user.id !== 'demo-user-id';
  let inboxCount: number | null = 5; // the demo Inbox
  if (live) {
    const { count, error } = await locals.supabase
      .from('applications')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'manual_apply');
    inboxCount = error ? null : (count ?? 0);
  }
  return { account: { name, email }, inboxCount, scan: scanStatus(new Date()), demo: !live };
};
