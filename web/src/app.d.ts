import type { User } from '@supabase/supabase-js';

declare global {
  namespace App {
    interface Locals {
      supabase: import('@supabase/supabase-js').SupabaseClient;
      user: User | null;
    }
    interface PageData {
      user: User | null;
    }
  }
}

export {};
