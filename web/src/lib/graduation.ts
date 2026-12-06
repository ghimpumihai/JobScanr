// Graduation year limits (#184), in UTC. The Settings load hands them to the year input and saveEducation checks
// against them, so the page and the server agree; parsing and the rest of the validation stay in the action.
export const GRAD_YEAR_MIN = 1950;

export function gradYearBounds(now: Date = new Date()): { min: number; max: number } {
  return { min: GRAD_YEAR_MIN, max: now.getUTCFullYear() + 10 };
}
