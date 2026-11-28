import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals }) => {
  // Not the session: its access and refresh tokens would be written into every page's HTML.
  return { user: locals.user };
};
